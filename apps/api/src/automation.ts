import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, Post, Put, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  and, apps, automationAuditEvents, automationCadencePlans, automationCadenceSlots, automationDateBackfills, automationGrants, automationRuleVersions, automationRunActions, automationRuns,
  automationRules, automationProblemChains, automationSchedules, automationWebhookAttempts, automationWebhookDeliveries, automationWebhookEndpoints, connectorConnections, connectorExcelRowEvents, connectorExcelWatches, connectorFileEvents, connectorFileWatches, eq, files, groupMembers, inArray, isNull, notifications, outbox, recordEvents, records, sql, tenantMembers, TenantContext, TenantTransaction, withTenantTransaction, workflowAssignments,
  type AutomationRuleConfig,
} from '@suzubase/db';
import {
  dateRelativeDueAt, dateRelativeScheduleKey, enumerateSlots, isIsoDate, isValidLocalTime, isValidTimezone, isoDateInZone, nextSlotAfter,
  type DateRelativeConfig, type FixedScheduleConfig, type ScheduleSlot,
} from './automation-schedule';
import { fieldContract, multiOptionFieldTypes, type FieldDefinition, type RecordData, type RecordResponse } from '@suzubase/shared-types';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { normalizeValue } from './field-values';
import { mergeNotification } from './notification-merge';
import { serializeRecord } from './record-events';
import { RecordService } from './records';
import { WorkflowRuntimeService } from './workflow-runtime';
import { createHash, randomUUID } from 'node:crypto';
import {
  checkWebhookUrl, classifyTransportResult, decryptWebhookSecret, defaultWebhookResolver, defaultWebhookTransport,
  encryptWebhookSecret, hashPayload, resolvePublicIps, summarizeResponse, webhookRetryDelayMs, webhookSignature,
  webhookUrlHash, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_MAX_REQUEST_BYTES, WEBHOOK_TIMEOUT_MS, WEBHOOK_CLAIM_LEASE_MS,
  type WebhookPolicy, type WebhookResolver, type WebhookTransport,
} from './automation-webhook';
import {
  acquireConnectorAccessToken, applyConnectorFailureSideEffects, asConnectorFailure,
  connectorEnvironment, ConnectorFailure, excelCellKey, excelCellToString, EXCEL_CELL_ADDRESS, executeConnectorAction,
  graphDownloadDriveItem, graphDriveDelta, graphGetDriveItem, graphGetWorkbookTable,
  graphResolveDriveItemByPath, resolveConnectorDeps,
  type ConnectorActionType, type ConnectorDeps, type DriveItem,
} from './connectors';
import { attachmentKey, localAttachmentStorage } from './storage';

export interface AutomationWebhookDeps {
  resolver?: WebhookResolver;
  transport?: WebhookTransport;
  random?: () => number;
}
import { identifier, parseInput } from './validation';

const eventTypes = ['record.created', 'record.updated', 'record.deleted', 'workflow.transitioned', 'workflow.rejected', 'schedule.fixed', 'schedule.dateRelative', 'connector.fileChanged', 'connector.excelRowAdded'] as const;

/** J5-3: reserved source keys a file-watch mapping may read from the
 * changed drive item. They are item metadata, never app fields, so the
 * grant/readable-field machinery must not treat them as field ids. */
export const CONNECTOR_FILE_SOURCE_KEYS = [
  'filename', 'fileid', 'fileurl', 'filesize', 'filemodified', 'changekind', 'file',
] as const;

const connectorFileWatch = z.strictObject({
  connectionId: identifier,
  folderItemId: z.string().trim().min(1).max(500).optional(),
  // J5-4: a SharePoint watch names the site drive it polls; OneDrive
  // watches omit it and keep polling the account's own drive.
  driveId: z.string().trim().min(1).max(200).optional(),
  kinds: z.array(z.enum(['added', 'changed'])).min(1).max(2).optional(),
  fileMappings: z.array(z.strictObject({
    targetFieldId: identifier,
    mode: z.enum(['constant', 'source']),
    value: z.unknown().optional(),
    sourceFieldId: z.string().trim().min(1).max(100).optional(),
  })).min(1).max(50),
});

/** J5-5: reserved source keys an Excel row-watch mapping may read
 * besides table column names: the row's key value and its 1-based
 * data-body row number. Like the file keys they are row metadata,
 * never app fields. */
export const CONNECTOR_EXCEL_SOURCE_KEYS = ['rowkey', 'rownumber'] as const;

const connectorExcelWatch = z.strictObject({
  connectionId: identifier,
  itemId: z.string().trim().min(1).max(500).optional(),
  itemPath: z.string().max(1000).optional(),
  tableName: z.string().trim().min(1).max(200),
  keyColumn: z.string().trim().min(1).max(200),
  rowMappings: z.array(z.strictObject({
    targetFieldId: identifier,
    mode: z.enum(['constant', 'source']),
    value: z.unknown().optional(),
    sourceFieldId: z.string().trim().min(1).max(200).optional(),
  })).min(1).max(50),
});

const fixedSchedule = z.strictObject({
  cadence: z.enum(['daily', 'weekly', 'monthly']),
  localTime: z.string(),
  timezone: z.string().min(1).max(100),
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  monthDay: z.number().int().min(1).max(31).optional(),
  missedRunPolicy: z.enum(['skip', 'catch_up_latest']).optional(),
});
const dateRelativeSchedule = z.strictObject({
  source: z.enum(['field', 'createdAt']),
  fieldId: identifier.optional(),
  offsetDays: z.number().int().min(-3650).max(3650),
  localTime: z.string(),
  timezone: z.string().min(1).max(100),
});
export const AUTOMATION_TENANT_RUN_RATE_LIMIT = 100;
export const AUTOMATION_TENANT_RUN_RATE_WINDOW_MS = 60_000;
export const AUTOMATION_TENANT_PENDING_LIMIT = 1_000;
export const AUTOMATION_PROBLEM_CHAIN_FAILURE_LIMIT = 3;
// P3-C C-3: guardrail audit rows (RATE_LIMITED / BACKLOG_LIMITED) are
// throttled per (tenant, app, rule, action): the first row in each window
// is always written; repeats inside the window are suppressed so a
// sustained limit cannot flood the append-only audit table. The signal is
// not lost -- the triggering event stays unprocessed and a later pass
// outside the window writes a fresh row.
export const AUTOMATION_GUARDRAIL_AUDIT_WINDOW_MS = 60_000;

// P3-C fixed cadence (T-3): one pass claims at most this many candidate
// records per slot; the remainder continues from the slot checkpoint on
// the next pass and is never discarded.
export const AUTOMATION_SCHEDULE_BATCH_LIMIT = 1_000;
// A claimed plan/slot whose worker died becomes resumable after this
// lease; run idempotency keys make resumption duplicate-safe.
export const AUTOMATION_SCHEDULE_CLAIM_LEASE_MS = 5 * 60_000;
// A due slot processed within this window of its scheduled instant is
// on time (the worker polls every 60s, so normal lateness is ~1 minute).
// A slot first seen later than this is "missed": the missed-run policy
// decides between skipping it and one controlled catch-up.
export const AUTOMATION_SCHEDULE_ON_TIME_GRACE_MS = 15 * 60_000;
// Due-plan backlog above this count alerts tenant admins (SYSTEM
// notification + audit row, throttled to one alert per day per tenant).
export const AUTOMATION_SCHEDULE_BACKLOG_ALERT_THRESHOLD = 100;

// J5-3 polling differential detection (connector.fileChanged): one pass
// polls at most this many due watches per tenant.
export const AUTOMATION_CONNECTOR_WATCH_BATCH = 50;
// One delta pass fires at most this many NEW item changes. The cap
// counts only entries that are not already in the event ledger: a
// pass first dedups the whole window against the ledger, then spends
// its budget on new entries only. While new entries remain beyond
// the budget the cursor does NOT advance, so the provider re-presents
// the window on the next pass and the remainder is picked up then --
// every entry is eventually ledgered and, when its kind is in scope,
// fired exactly once. Nothing is silently dropped. (J53-F2: the
// earlier shape sliced the raw window to the cap BEFORE dedup, so
// already-ledgered entries refilled the slice on every pass and
// entries past the cap starved forever, never even reaching the
// ledger.)
export const AUTOMATION_CONNECTOR_DELTA_ITEM_LIMIT = 200;

/** Poll cadence for connector file watches: operator-tunable via
 * SUZUBASE_CONNECTOR_POLL_INTERVAL_SECONDS, frozen floor of 300s
 * (provider quota protection), default 900s. */
export function connectorPollIntervalSeconds(): number {
  const raw = Number(process.env.SUZUBASE_CONNECTOR_POLL_INTERVAL_SECONDS ?? 900);
  if (!Number.isFinite(raw) || raw <= 0) return 900;
  return Math.max(300, Math.floor(raw));
}

// P3-C date-relative (T-3 lower half): brief 3.2 late window -- a plan
// executed within 24 ACTUAL hours of its due_at (UTC) is a late
// execution (marked LATE); past the window the plan is MISSED and never
// executes. The 24h window itself is the brief's explicit contract and
// is NOT the fixed-cadence 15-minute grace; the grace is reused here
// only to classify the boundary between an on-time execution and a
// late one (the worker polls every 60s, so without a grace every
// normal execution would be "late" and SUCCEEDED unreachable).
export const AUTOMATION_DATE_RELATIVE_LATE_WINDOW_MS = 24 * 3_600_000;
// Aggregated MISSED alerting: at or above this many plans marked MISSED
// in one pass, tenant admins get ONE summary SYSTEM notification (daily
// dedup) instead of one message per missed plan.
export const AUTOMATION_DATE_RELATIVE_MISSED_ALERT_THRESHOLD = 100;

// P3-C C-0 (option a): maintenanceTenants() contexts carry the nil UUID as
// userId; that identity is not a tenant member, so audit rows written from
// such a context must not claim it as actor. System actions are recorded
// with actor_id NULL and actor_type 'SYSTEM' (migration 0043); every other
// context keeps its real member actor with actor_type 'USER'.
export const SYSTEM_ACTOR_USER_ID = '00000000-0000-0000-0000-000000000000';
export function auditActor(context: TenantContext): { actorId: string | null; actorType: 'USER' | 'SYSTEM' } {
  return context.userId === SYSTEM_ACTOR_USER_ID
    ? { actorId: null, actorType: 'SYSTEM' }
    : { actorId: context.userId, actorType: 'USER' };
}

export function automationUpdateNeeded(currentValue: unknown, targetValue: unknown) {
  if (Object.is(currentValue, targetValue)) return false;
  if (typeof currentValue === 'object' && typeof targetValue === 'object' && currentValue !== null && targetValue !== null) {
    return JSON.stringify(currentValue) !== JSON.stringify(targetValue);
  }
  return true;
}
const condition = z.strictObject({
  fieldId: identifier,
  operator: z.enum(['eq', 'ne', 'gt', 'lt', 'gte', 'lte', 'contains', 'not_contains', 'empty', 'nonempty',
    'in', 'contains_any', 'contains_all', 'changed_to']),
  value: z.unknown().optional(),
});
const conditionGroup = z.strictObject({
  operator: z.enum(['and', 'or']).default('and'),
  groups: z.array(z.strictObject({ conditions: z.array(condition).max(50) })).max(50),
});
const config = z.strictObject({
  schemaVersion: z.literal(1),
  // J5 / U-J-17 stand-in: scenarios carry a free-text group label in place
  // of a kintone-style project master (two-layer model, brief section 3.1).
  group: z.string().trim().max(60).optional(),
  trigger: z.strictObject({
    eventType: z.enum(eventTypes),
    fieldId: identifier.optional(),
    oldValue: z.unknown().optional(),
    newValue: z.unknown().optional(),
    fromStateId: identifier.optional(),
    toStateId: identifier.optional(),
    allowManual: z.boolean().optional(),
    schedule: fixedSchedule.optional(),
    dateRelative: dateRelativeSchedule.optional(),
    connectorFileWatch: connectorFileWatch.optional(),
    connectorExcelWatch: connectorExcelWatch.optional(),
  }),
  conditions: z.strictObject({
    eventSnapshot: conditionGroup,
    currentState: conditionGroup,
  }),
  actions: z.array(z.strictObject({
    actionId: identifier,
    type: z.enum(['NOTIFY', 'UPDATE_FIELDS', 'CREATE_RECORD', 'ADVANCE_WORKFLOW', 'WEBHOOK',
      'CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL',
      'CONNECTOR_ONEDRIVE_UPLOAD', 'CONNECTOR_ONEDRIVE_DOWNLOAD',
      'CONNECTOR_SHAREPOINT_UPLOAD', 'CONNECTOR_SHAREPOINT_DOWNLOAD',
      'CONNECTOR_SHAREPOINT_CREATE_FOLDER', 'CONNECTOR_SHAREPOINT_APPEND_ITEM',
      'CONNECTOR_EXCEL_APPEND_ROW', 'CONNECTOR_EXCEL_UPDATE_ROW', 'CONNECTOR_EXCEL_SET_CELL']),
    targetAppId: identifier.optional(),
    targetFieldIds: z.array(identifier).max(100).optional(),
    notify: z.strictObject({
      recipientUserIds: z.array(identifier).max(100).optional(),
      recipientGroupIds: z.array(identifier).max(50).optional(),
      recipientFieldId: identifier.optional(),
      recipientAssignee: z.boolean().optional(),
      title: z.string().max(200).optional(),
      body: z.string().max(2000).optional(),
    }).optional(),
    updates: z.array(z.strictObject({
      fieldId: identifier,
      mode: z.enum(['set', 'increment', 'decrement', 'clear', 'copy']),
      value: z.unknown().optional(),
      sourceFieldId: identifier.optional(),
    })).max(100).optional(),
    mappings: z.array(z.strictObject({
      targetFieldId: identifier,
      mode: z.enum(['constant', 'source']),
      value: z.unknown().optional(),
      sourceFieldId: identifier.optional(),
    })).max(100).optional(),
    workflowActionId: identifier.optional(),
    webhook: z.strictObject({
      endpointId: identifier,
    }).optional(),
    connector: z.strictObject({
      connectionId: identifier,
      teamId: z.string().trim().min(1).max(200).optional(),
      channelId: z.string().trim().min(1).max(200).optional(),
      calendarId: z.string().trim().min(1).max(200).optional(),
      message: z.string().max(4000).optional(),
      subject: z.string().max(500).optional(),
      body: z.string().max(8000).optional(),
      start: z.string().max(64).optional(),
      end: z.string().max(64).optional(),
      durationMinutes: z.number().int().min(1).max(1440).optional(),
      timeZone: z.string().max(64).optional(),
      toRecipients: z.array(z.string().trim().min(3).max(320)).max(50).optional(),
      errorNotifyEmail: z.boolean().optional(),
      sourceFieldId: identifier.optional(),
      folderPath: z.string().max(500).optional(),
      itemId: z.string().trim().min(1).max(500).optional(),
      itemPath: z.string().max(1000).optional(),
      targetFieldId: identifier.optional(),
      // SharePoint (J5-4): the named site drive for the file actions,
      // the site/list for the append, the parent + name for folder
      // creation, and the list field values for the append (column
      // names are Graph list column internal names, never app fields).
      driveId: z.string().trim().min(1).max(200).optional(),
      siteId: z.string().trim().min(1).max(500).optional(),
      listId: z.string().trim().min(1).max(500).optional(),
      parentItemId: z.string().trim().min(1).max(500).optional(),
      folderName: z.string().max(255).optional(),
      itemFields: z.array(z.strictObject({
        name: z.string().trim().min(1).max(200),
        mode: z.enum(['constant', 'source']),
        value: z.unknown().optional(),
        sourceFieldId: identifier.optional(),
      })).min(1).max(50).optional(),
      tableName: z.string().trim().min(1).max(200).optional(),
      keyColumn: z.string().trim().min(1).max(200).optional(),
      worksheet: z.string().trim().min(1).max(200).optional(),
      cellAddress: z.string().trim().min(1).max(16).optional(),
      cellValue: z.string().max(4000).optional(),
      excelColumns: z.array(z.strictObject({
        column: z.string().trim().min(1).max(200),
        mode: z.enum(['constant', 'source']),
        value: z.unknown().optional(),
        sourceFieldId: identifier.optional(),
      })).min(1).max(100).optional(),
    }).optional(),
  })).max(50).refine((actions) => new Set(actions.map(({ actionId }) => actionId)).size === actions.length),
}).superRefine((value, ctx) => {
  const { trigger } = value;
  if (trigger.fieldId && trigger.eventType !== 'record.updated') {
    ctx.addIssue({ code: 'custom', message: 'Field-change selectors are only valid for record updates' });
  }
  if ((('oldValue' in trigger && trigger.oldValue !== undefined) || ('newValue' in trigger && trigger.newValue !== undefined)) && !trigger.fieldId) {
    ctx.addIssue({ code: 'custom', message: 'Field-change value constraints require a field' });
  }
  if (trigger.eventType.startsWith('workflow.') && !trigger.toStateId) {
    ctx.addIssue({ code: 'custom', message: 'Workflow triggers require a target state' });
  }
  if (trigger.eventType === 'schedule.fixed') {
    if (!trigger.schedule) {
      ctx.addIssue({ code: 'custom', message: 'Fixed-schedule triggers require a schedule configuration' });
    } else {
      const schedule = trigger.schedule;
      if (trigger.fieldId || trigger.fromStateId || trigger.toStateId ||
        'oldValue' in trigger && trigger.oldValue !== undefined || 'newValue' in trigger && trigger.newValue !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'Fixed-schedule triggers do not take event selectors' });
      }
      if (!isValidLocalTime(schedule.localTime)) {
        ctx.addIssue({ code: 'custom', message: 'Schedule localTime must be HH:MM (24-hour)' });
      }
      if (!isValidTimezone(schedule.timezone)) {
        ctx.addIssue({ code: 'custom', message: 'Schedule timezone must be an IANA timezone identifier' });
      }
      if (schedule.cadence === 'weekly' && !schedule.weekdays?.length) {
        ctx.addIssue({ code: 'custom', message: 'Weekly schedules require at least one weekday' });
      }
      if (schedule.cadence === 'weekly' && schedule.weekdays &&
        new Set(schedule.weekdays).size !== schedule.weekdays.length) {
        ctx.addIssue({ code: 'custom', message: 'Weekly schedule weekdays must be unique' });
      }
      if (schedule.cadence !== 'weekly' && schedule.weekdays) {
        ctx.addIssue({ code: 'custom', message: 'Only weekly schedules take weekdays' });
      }
      if (schedule.cadence === 'monthly' && schedule.monthDay === undefined) {
        ctx.addIssue({ code: 'custom', message: 'Monthly schedules require a month day' });
      }
      if (schedule.cadence !== 'monthly' && schedule.monthDay !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'Only monthly schedules take a month day' });
      }
    }
  } else if (trigger.schedule) {
    ctx.addIssue({ code: 'custom', message: 'Only fixed-schedule triggers take a schedule configuration' });
  }
  if (trigger.eventType === 'schedule.dateRelative') {
    if (!trigger.dateRelative) {
      ctx.addIssue({ code: 'custom', message: 'Date-relative triggers require a dateRelative configuration' });
    } else {
      const relative = trigger.dateRelative;
      if (trigger.fieldId || trigger.fromStateId || trigger.toStateId ||
        'oldValue' in trigger && trigger.oldValue !== undefined || 'newValue' in trigger && trigger.newValue !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'Date-relative triggers do not take event selectors' });
      }
      if (relative.source === 'field' && !relative.fieldId) {
        ctx.addIssue({ code: 'custom', message: 'Date-relative field source requires a fieldId' });
      }
      if (relative.source === 'createdAt' && relative.fieldId) {
        ctx.addIssue({ code: 'custom', message: 'Date-relative createdAt source takes no fieldId' });
      }
      if (!isValidLocalTime(relative.localTime)) {
        ctx.addIssue({ code: 'custom', message: 'Date-relative localTime must be HH:MM (24-hour)' });
      }
      if (!isValidTimezone(relative.timezone)) {
        ctx.addIssue({ code: 'custom', message: 'Date-relative timezone must be an IANA timezone identifier' });
      }
    }
  } else if (trigger.dateRelative) {
    ctx.addIssue({ code: 'custom', message: 'Only date-relative triggers take a dateRelative configuration' });
  }
  if (trigger.eventType === 'connector.fileChanged') {
    if (!trigger.connectorFileWatch) {
      ctx.addIssue({ code: 'custom', message: 'Connector file-change triggers require a connectorFileWatch configuration' });
    } else {
      if (trigger.fieldId || trigger.fromStateId || trigger.toStateId ||
        'oldValue' in trigger && trigger.oldValue !== undefined || 'newValue' in trigger && trigger.newValue !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'Connector file-change triggers do not take event selectors' });
      }
      const watch = trigger.connectorFileWatch;
      if (watch.kinds && new Set(watch.kinds).size !== watch.kinds.length) {
        ctx.addIssue({ code: 'custom', message: 'File-change kinds must be unique' });
      }
      const mappedTargets = watch.fileMappings.map(({ targetFieldId }) => targetFieldId);
      if (new Set(mappedTargets).size !== mappedTargets.length) {
        ctx.addIssue({ code: 'custom', message: 'File mappings must target each field at most once' });
      }
      for (const mapping of watch.fileMappings) {
        if (mapping.mode === 'source' && !mapping.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'source file mappings require a source key' });
        }
        if (mapping.mode === 'source' && mapping.sourceFieldId &&
          !(CONNECTOR_FILE_SOURCE_KEYS as readonly string[]).includes(mapping.sourceFieldId)) {
          ctx.addIssue({ code: 'custom', message: 'File mapping source keys are limited to the reserved item keys: ' + CONNECTOR_FILE_SOURCE_KEYS.join(', ') });
        }
        if (mapping.mode === 'constant' && !('value' in mapping)) {
          ctx.addIssue({ code: 'custom', message: 'constant file mappings require a value' });
        }
        if (mapping.mode === 'constant' && mapping.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'Only source file mappings take a source key' });
        }
      }
    }
  } else if (trigger.connectorFileWatch) {
    ctx.addIssue({ code: 'custom', message: 'Only connector file-change triggers take a connectorFileWatch configuration' });
  }
  if (trigger.eventType === 'connector.excelRowAdded') {
    if (!trigger.connectorExcelWatch) {
      ctx.addIssue({ code: 'custom', message: 'Connector Excel row triggers require a connectorExcelWatch configuration' });
    } else {
      if (trigger.fieldId || trigger.fromStateId || trigger.toStateId ||
        'oldValue' in trigger && trigger.oldValue !== undefined || 'newValue' in trigger && trigger.newValue !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'Connector Excel row triggers do not take event selectors' });
      }
      const watch = trigger.connectorExcelWatch;
      if (Boolean(watch.itemId) === Boolean(watch.itemPath)) {
        ctx.addIssue({ code: 'custom', message: 'Excel row watches take exactly one of a workbook item id or an item path' });
      }
      const mappedTargets = watch.rowMappings.map(({ targetFieldId }) => targetFieldId);
      if (new Set(mappedTargets).size !== mappedTargets.length) {
        ctx.addIssue({ code: 'custom', message: 'Row mappings must target each field at most once' });
      }
      for (const mapping of watch.rowMappings) {
        if (mapping.mode === 'source' && !mapping.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'source row mappings require a column name or a reserved key' });
        }
        if (mapping.mode === 'constant' && !('value' in mapping)) {
          ctx.addIssue({ code: 'custom', message: 'constant row mappings require a value' });
        }
        if (mapping.mode === 'constant' && mapping.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'Only source row mappings take a source column' });
        }
      }
    }
  } else if (trigger.connectorExcelWatch) {
    ctx.addIssue({ code: 'custom', message: 'Only connector Excel row triggers take a connectorExcelWatch configuration' });
  }
  const sameIds = (left: string[], right: string[]) =>
    left.length === right.length && left.every((id) => right.includes(id));
  for (const action of value.actions) {
    if (action.type === 'NOTIFY') {
      const notify = action.notify;
      if (!notify || !(notify.recipientUserIds?.length || notify.recipientGroupIds?.length ||
        notify.recipientFieldId || notify.recipientAssignee)) {
        ctx.addIssue({ code: 'custom', message: 'NOTIFY actions require at least one recipient source' });
      }
    }
    if (action.type === 'UPDATE_FIELDS') {
      if (!action.updates?.length) ctx.addIssue({ code: 'custom', message: 'UPDATE_FIELDS actions require updates' });
      for (const update of action.updates ?? []) {
        if (update.mode === 'copy' && !update.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'copy updates require a source field' });
        }
        if (update.mode !== 'copy' && update.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'Only copy updates take a source field' });
        }
        if (['set', 'increment', 'decrement'].includes(update.mode) && !('value' in update)) {
          ctx.addIssue({ code: 'custom', message: update.mode + ' updates require a value' });
        }
        if (update.mode === 'clear' && 'value' in update) {
          ctx.addIssue({ code: 'custom', message: 'clear updates take no value' });
        }
      }
      if (action.targetFieldIds && !sameIds(action.targetFieldIds, (action.updates ?? []).map(({ fieldId }) => fieldId))) {
        ctx.addIssue({ code: 'custom', message: 'UPDATE_FIELDS targetFieldIds must equal the updated fields' });
      }
    }
    if (action.type === 'CREATE_RECORD') {
      if (!action.targetAppId) ctx.addIssue({ code: 'custom', message: 'CREATE_RECORD actions require a target application' });
      if (!action.mappings?.length) ctx.addIssue({ code: 'custom', message: 'CREATE_RECORD actions require mappings' });
      for (const mapping of action.mappings ?? []) {
        if (mapping.mode === 'source' && !mapping.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'source mappings require a source field' });
        }
        if (mapping.mode === 'constant' && !('value' in mapping)) {
          ctx.addIssue({ code: 'custom', message: 'constant mappings require a value' });
        }
      }
      if (action.targetFieldIds && !sameIds(action.targetFieldIds, (action.mappings ?? []).map(({ targetFieldId }) => targetFieldId))) {
        ctx.addIssue({ code: 'custom', message: 'CREATE_RECORD targetFieldIds must equal the mapped fields' });
      }
    }
    if (action.type === 'ADVANCE_WORKFLOW' && !action.workflowActionId) {
      ctx.addIssue({ code: 'custom', message: 'ADVANCE_WORKFLOW actions require a workflow action' });
    }
    if (action.type !== 'WEBHOOK' && action.webhook) {
      ctx.addIssue({ code: 'custom', message: 'Only WEBHOOK actions take a webhook configuration' });
    }
    if (action.type.startsWith('CONNECTOR_')) {
      const connector = action.connector;
      if (!connector) {
        ctx.addIssue({ code: 'custom', message: 'Connector actions require a connector configuration' });
      } else if (action.type === 'CONNECTOR_TEAMS_POST' &&
        !(connector.teamId && connector.channelId && connector.message)) {
        ctx.addIssue({ code: 'custom', message: 'Teams post actions require a team, a channel and a message' });
      } else if (action.type === 'CONNECTOR_OUTLOOK_EVENT' && !(connector.subject && connector.start)) {
        ctx.addIssue({ code: 'custom', message: 'Outlook event actions require a subject and a start' });
      } else if (action.type === 'CONNECTOR_OUTLOOK_MAIL' &&
        !(connector.toRecipients?.length && connector.subject)) {
        ctx.addIssue({ code: 'custom', message: 'Outlook mail actions require recipients and a subject' });
      } else if (action.type === 'CONNECTOR_ONEDRIVE_UPLOAD' && !connector.sourceFieldId) {
        ctx.addIssue({ code: 'custom', message: 'OneDrive upload actions require a source attachment field' });
      } else if (action.type === 'CONNECTOR_ONEDRIVE_DOWNLOAD') {
        if (!connector.targetFieldId) {
          ctx.addIssue({ code: 'custom', message: 'OneDrive download actions require a target attachment field' });
        }
        if (Boolean(connector.itemId) === Boolean(connector.itemPath)) {
          ctx.addIssue({ code: 'custom', message: 'OneDrive download actions take exactly one of an item id or an item path' });
        }
      } else if (action.type === 'CONNECTOR_SHAREPOINT_UPLOAD') {
        if (!connector.driveId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint upload actions require a drive id' });
        }
        if (!connector.sourceFieldId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint upload actions require a source attachment field' });
        }
      } else if (action.type === 'CONNECTOR_SHAREPOINT_DOWNLOAD') {
        if (!connector.driveId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint download actions require a drive id' });
        }
        if (!connector.targetFieldId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint download actions require a target attachment field' });
        }
        if (Boolean(connector.itemId) === Boolean(connector.itemPath)) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint download actions take exactly one of an item id or an item path' });
        }
      } else if (action.type === 'CONNECTOR_SHAREPOINT_CREATE_FOLDER') {
        if (!connector.driveId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint create-folder actions require a drive id' });
        }
        if (!connector.folderName?.trim()) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint create-folder actions require a folder name' });
        } else if (/[/\\]/.test(connector.folderName)) {
          ctx.addIssue({ code: 'custom', message: 'A SharePoint folder name must not contain path separators' });
        }
      } else if (action.type === 'CONNECTOR_SHAREPOINT_APPEND_ITEM') {
        if (!connector.siteId || !connector.listId) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint append-item actions require a site id and a list id' });
        }
        if (!connector.itemFields?.length) {
          ctx.addIssue({ code: 'custom', message: 'SharePoint append-item actions require at least one field value' });
        }
        for (const field of connector.itemFields ?? []) {
          if (field.mode === 'source' && !field.sourceFieldId) {
            ctx.addIssue({ code: 'custom', message: 'SharePoint append-item source values require a source field' });
          }
          if (field.mode === 'constant' && !('value' in field)) {
            ctx.addIssue({ code: 'custom', message: 'SharePoint append-item constant values require a value' });
          }
          if (field.mode === 'constant' && field.sourceFieldId) {
            ctx.addIssue({ code: 'custom', message: 'Only source append-item values take a source field' });
          }
        }
      } else if (action.type === 'CONNECTOR_EXCEL_APPEND_ROW' || action.type === 'CONNECTOR_EXCEL_UPDATE_ROW') {
        if (!connector.tableName || !connector.keyColumn) {
          ctx.addIssue({ code: 'custom', message: 'Excel row actions require a table name and a key column' });
        }
        if (Boolean(connector.itemId) === Boolean(connector.itemPath)) {
          ctx.addIssue({ code: 'custom', message: 'Excel actions take exactly one of a workbook item id or an item path' });
        }
        if (!connector.excelColumns?.length) {
          ctx.addIssue({ code: 'custom', message: 'Excel row actions require at least one column value' });
        }
        const columns = (connector.excelColumns ?? []).map(({ column }) => column.trim());
        if (new Set(columns).size !== columns.length) {
          ctx.addIssue({ code: 'custom', message: 'Excel column values must name each column at most once' });
        }
        if (connector.keyColumn && !columns.includes(connector.keyColumn.trim())) {
          ctx.addIssue({ code: 'custom', message: 'Excel row actions must carry a value for the key column' });
        }
        for (const entry of connector.excelColumns ?? []) {
          if (entry.mode === 'source' && !entry.sourceFieldId) {
            ctx.addIssue({ code: 'custom', message: 'source Excel column values require a source field' });
          }
          if (entry.mode === 'constant' && !('value' in entry)) {
            ctx.addIssue({ code: 'custom', message: 'constant Excel column values require a value' });
          }
          if (entry.mode === 'constant' && entry.sourceFieldId) {
            ctx.addIssue({ code: 'custom', message: 'Only source Excel column values take a source field' });
          }
        }
      } else if (action.type === 'CONNECTOR_EXCEL_SET_CELL') {
        if (!connector.worksheet || !connector.cellAddress || connector.cellValue === undefined) {
          ctx.addIssue({ code: 'custom', message: 'Excel cell actions require a worksheet, a cell address and a value' });
        }
        if (connector.cellAddress && !EXCEL_CELL_ADDRESS.test(connector.cellAddress)) {
          ctx.addIssue({ code: 'custom', message: 'Excel cell address must be in A1 notation' });
        }
        if (Boolean(connector.itemId) === Boolean(connector.itemPath)) {
          ctx.addIssue({ code: 'custom', message: 'Excel actions take exactly one of a workbook item id or an item path' });
        }
      }
    }
    if (!action.type.startsWith('CONNECTOR_') && action.connector) {
      ctx.addIssue({ code: 'custom', message: 'Only connector actions take a connector configuration' });
    }
  }
});
const createRuleInput = z.strictObject({ name: z.string().trim().min(1).max(120), config });
const draftInput = z.strictObject({ config });
const grantInput = z.strictObject({
  version: z.number().int().positive(),
  sourceAppId: identifier,
  readableFieldIds: z.array(identifier).max(500),
  targetAppIds: z.array(identifier).max(50),
  writableFieldIds: z.array(identifier).max(500),
  allowedOperations: z.array(z.enum(['NOTIFY', 'UPDATE_FIELDS', 'CREATE_RECORD', 'ADVANCE_WORKFLOW', 'WEBHOOK',
    'CONNECTOR_TEAMS_POST', 'CONNECTOR_OUTLOOK_EVENT', 'CONNECTOR_OUTLOOK_MAIL',
    'CONNECTOR_ONEDRIVE_UPLOAD', 'CONNECTOR_ONEDRIVE_DOWNLOAD',
    'CONNECTOR_SHAREPOINT_UPLOAD', 'CONNECTOR_SHAREPOINT_DOWNLOAD',
    'CONNECTOR_SHAREPOINT_CREATE_FOLDER', 'CONNECTOR_SHAREPOINT_APPEND_ITEM',
    'CONNECTOR_EXCEL_APPEND_ROW', 'CONNECTOR_EXCEL_UPDATE_ROW', 'CONNECTOR_EXCEL_SET_CELL'])).max(19),
});
const versionInput = z.strictObject({ version: z.number().int().positive() });
const enableInput = z.strictObject({ enabled: z.boolean() });
const manualRunInput = z.strictObject({
  recordId: identifier,
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});
const webhookEndpointInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2000),
  policy: z.enum(['AUTO_RETRY_AT_LEAST_ONCE', 'MANUAL_ON_UNCERTAIN']),
  secret: z.string().min(8).max(500)
});
const webhookEndpointUpdateInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  url: z.string().trim().min(1).max(2000).optional(),
  policy: z.enum(['AUTO_RETRY_AT_LEAST_ONCE', 'MANUAL_ON_UNCERTAIN']).optional(),
});
const webhookSecretInput = z.strictObject({ secret: z.string().min(8).max(500) });

export const automationHttp = {
  createRuleInput,
  draftInput,
  grantInput,
  versionInput,
  enableInput,
  rule: z.looseObject({ id: identifier, name: z.string(), enabled: z.boolean(), archivedAt: z.string().nullable().optional() }),
  version: z.looseObject({ ruleId: identifier, version: z.number().int(), status: z.string(), trigger: z.unknown(), conditions: z.unknown(), actions: z.unknown() }),
  grant: z.looseObject({ id: identifier, ruleId: identifier, ruleVersion: z.number().int(), revokedAt: z.string().nullable().optional() }),
  manualRunInput,
  run: z.looseObject({
    id: identifier, ruleId: identifier, ruleVersion: z.number().int(), status: z.string(),
    recordId: identifier, eventId: identifier.nullable().optional(), lastError: z.string().nullable().optional(),
  }),
  runAction: z.looseObject({
    actionId: identifier, actionType: z.string(), status: z.string(),
    errorCode: z.string().nullable().optional(), resultRef: z.string().nullable().optional(),
    attemptCount: z.number().int().optional(),
  }),
  runDetail: z.looseObject({ run: z.unknown(), actions: z.array(z.unknown()) }),
  runPage: z.looseObject({ items: z.array(z.unknown()), total: z.number().int() }),
  auditEvent: z.looseObject({
    id: identifier, action: z.string(), ruleId: identifier.nullable().optional(),
    actorId: identifier.nullable().optional(), details: z.unknown().optional(),
  }),
  auditPage: z.looseObject({ items: z.array(z.unknown()), total: z.number().int() }),
  summary: z.looseObject({ rules: z.array(z.unknown()), backlog: z.number().int(), unprocessedEvents: z.number().int() }),
  webhookEndpointInput,
  webhookEndpointUpdateInput,
  webhookSecretInput,
  webhookEndpoint: z.looseObject({
    id: identifier, name: z.string(), url: z.string(), policy: z.string(),
    keyVersion: z.number().int(), validated: z.boolean(),
    credentialPending: z.boolean().optional(),
  }),
  webhookDeliveryPage: z.looseObject({ items: z.array(z.unknown()), attempts: z.array(z.unknown()), total: z.number().int() }),
  result: z.looseObject({}),
};

export function automationActionCausation(run: {
  id: string; rootCausationId: string; causationDepth: number; ruleId: string;
}, actionId: string) {
  return {
    rootCausationId: run.rootCausationId,
    parentRunId: run.id,
    causationDepth: run.causationDepth,
    originRuleId: run.ruleId,
    originActionId: actionId,
  };
}

type Group = z.infer<typeof conditionGroup>;
type Condition = z.infer<typeof condition>;
const missing = Symbol('missing');

function valueAt(data: Record<string, unknown>, id: string) {
  return Object.hasOwn(data, id) ? data[id] : missing;
}

function compare(left: unknown | typeof missing, right: unknown) {
  if (left === missing) return false;
  if (left === right) return true;
  if (left === null || right === null || left === undefined || right === undefined) return false;
  if (Array.isArray(left) || Array.isArray(right) || typeof left === 'object' || typeof right === 'object') {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return String(left) === String(right);
}

function collection(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type Change = { fieldId: string; oldValue: unknown; newValue: unknown; oldPresent?: boolean; newPresent?: boolean };

function evaluateOne(data: Record<string, unknown>, item: Condition, changes: Change[]) {
  const left = valueAt(data, item.fieldId);
  const right = item.value;
  switch (item.operator) {
    case 'empty': return left === missing || left === null || left === '' || Array.isArray(left) && left.length === 0;
    case 'nonempty': return !(left === missing || left === null || left === '' || Array.isArray(left) && left.length === 0);
    case 'eq': return compare(left, right);
    case 'ne': return left !== missing && !compare(left, right);
    case 'changed_to': return changes.some((change) => change.fieldId === item.fieldId &&
      (change.newPresent === true || change.newPresent !== false && change.newValue !== null) && compare(change.newValue, right));
    case 'contains': {
      const values = collection(left);
      return values.length ? values.some((value) => compare(value, right))
        : typeof left === 'string' && left.includes(String(right ?? ''));
    }
    case 'not_contains': {
      const values = collection(left);
      return values.length ? !values.some((value) => compare(value, right))
        : left === missing || left === null || typeof left === 'string' && !left.includes(String(right ?? ''));
    }
    case 'in': {
      if (!Array.isArray(right)) return false;
      const values = collection(left);
      return values.length ? values.some((entry) => right.some((value) => compare(entry, value)))
        : right.some((value) => compare(left, value));
    }
    case 'contains_any': return Array.isArray(right) && collection(left).some((entry) => right.some((value) => compare(entry, value)));
    case 'contains_all': return Array.isArray(right) && right.every((value) => collection(left).some((entry) => compare(entry, value)));
    case 'gt':
    case 'lt':
    case 'gte':
    case 'lte': {
      if (left === missing || left === null || right === null || right === undefined) return false;
        const numeric = (value: unknown) => typeof value === 'number' ||
          typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value);
        if (numeric(left) && numeric(right)) {
          const a = new Decimal(String(left));
          const b = new Decimal(String(right));
        const order = a.comparedTo(b);
        return item.operator === 'gt' ? order > 0 : item.operator === 'lt' ? order < 0 : item.operator === 'gte' ? order >= 0 : order <= 0;
      }
      const order = String(left).localeCompare(String(right));
      return item.operator === 'gt' ? order > 0 : item.operator === 'lt' ? order < 0 : item.operator === 'gte' ? order >= 0 : order <= 0;
    }
  }
}

function evaluateGroup(data: Record<string, unknown>, group: Group, changes: Change[]) {
  if (!group.groups.length) return true;
  const groupResults = group.groups.map(({ conditions }) => conditions.every((item) => evaluateOne(data, item, changes)));
  return group.operator === 'and' ? groupResults.every(Boolean) : groupResults.some(Boolean);
}

function fieldsFor(configValue: AutomationRuleConfig) {
  const ids = new Set<string>();
  const trigger = configValue.trigger;
  if (trigger.fieldId) ids.add(trigger.fieldId);
  if (trigger.dateRelative?.fieldId) ids.add(trigger.dateRelative.fieldId);
  for (const stage of [configValue.conditions.eventSnapshot, configValue.conditions.currentState]) {
    for (const group of stage.groups) for (const item of group.conditions) ids.add(item.fieldId);
  }
  for (const action of configValue.actions) {
    if (action.notify?.recipientFieldId) ids.add(action.notify.recipientFieldId);
    for (const text of [action.notify?.title, action.notify?.body]) {
      for (const match of text?.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g) ?? []) ids.add(match[1].toLowerCase());
    }
    for (const text of [action.connector?.message, action.connector?.subject, action.connector?.body,
      action.connector?.folderPath, action.connector?.itemPath, action.connector?.cellValue]) {
      for (const match of text?.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g) ?? []) ids.add(match[1].toLowerCase());
    }
    // J5-3: the OneDrive upload reads the trigger record's attachment
    // field, so that field belongs to the readable set. The download's
    // target field is a WRITE target (derived into targetFieldIds by
    // configOf), not a read. File-watch mapping sources are reserved
    // item keys, never fields, and stay out of this set by design.
    if (action.connector?.sourceFieldId) ids.add(action.connector.sourceFieldId);
    // J5-4: SharePoint append-item source values read trigger-record
    // fields, so they join the readable set (and the grant surface)
    // exactly like CREATE_RECORD mapping sources.
    for (const field of action.connector?.itemFields ?? []) {
      if (field.mode === 'source' && field.sourceFieldId) ids.add(field.sourceFieldId);
    }
    for (const text of [action.connector?.folderName]) {
      for (const match of text?.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g) ?? []) ids.add(match[1].toLowerCase());
    }
    // J5-5: Excel column values in source mode read the trigger
    // record's fields, so they belong to the readable set exactly
    // like CREATE_RECORD mapping sources. Row-watch mapping sources
    // are table column names / reserved keys, never fields.
    for (const entry of action.connector?.excelColumns ?? []) {
      if (entry.sourceFieldId) ids.add(entry.sourceFieldId);
    }
    for (const update of action.updates ?? []) if (update.sourceFieldId) ids.add(update.sourceFieldId);
    for (const mapping of action.mappings ?? []) if (mapping.sourceFieldId) ids.add(mapping.sourceFieldId);
  }
  return ids;
}

function renderTemplate(template: string, data: Record<string, unknown>, readable: ReadonlySet<string>) {
  return template.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (_match, rawFieldId: string) => {
    const fieldId = rawFieldId.toLowerCase();
    if (!readable.has(fieldId)) return '';
    const value = data[fieldId];
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) return value.join(', ');
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  });
}

function templateFieldIds(text: string | undefined) {
  return [...(text?.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g) ?? [])].map((match) => match[1].toLowerCase());
}

function codedError(code: string, message: string) {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

function actionErrorCode(error: unknown, type: string) {
  const coded = (error as { code?: unknown } | null)?.code;
  if (typeof coded === 'string') return coded;
  if (error instanceof ConflictException) return 'REVISION_CONFLICT';
  if (error instanceof ForbiddenException) return 'ACTION_FORBIDDEN';
  if (error instanceof NotFoundException) return 'ACTION_NOT_FOUND';
  if (error instanceof BadRequestException) return 'ACTION_INPUT_INVALID';
  return `${type}_EXECUTION_FAILED`;
}

function supportedCondition(item: Condition, field: FieldDefinition) {
  if (!fieldContract[field.type].filter) return false;
  if (['gt', 'lt', 'gte', 'lte'].includes(item.operator)) {
    return ['number', 'date', 'datetime', 'time', 'text', 'email', 'link'].includes(field.type);
  }
  if (['contains', 'not_contains'].includes(item.operator)) return ['text', 'multiline', 'rich-text'].includes(field.type) || ['checkbox', 'multi-select'].includes(field.type);
  if (['contains_any', 'contains_all'].includes(item.operator)) return ['checkbox', 'multi-select', 'user', 'group', 'organization'].includes(field.type);
  if (item.operator === 'in') return Array.isArray(item.value);
  return true;
}

export function cycleFindings(rules: { appId: string; config: AutomationRuleConfig }[]) {
  const edges = rules.flatMap((rule, sourceIndex) => rule.config.actions.flatMap((action) => {
    const producedEvent = {
      CREATE_RECORD: 'record.created', UPDATE_FIELDS: 'record.updated', ADVANCE_WORKFLOW: 'workflow.transitioned',
    }[action.type];
    if (!producedEvent) return [];
    const targetApp = action.targetAppId ?? rule.appId;
    return rules.flatMap((targetRule, targetIndex) => targetRule.appId === targetApp &&
      targetRule.config.trigger.eventType === producedEvent ? [{
        from: sourceIndex, to: targetIndex, appId: targetApp,
        deterministic: action.type === 'CREATE_RECORD' &&
          rule.config.conditions.eventSnapshot.groups.every(({ conditions }) => !conditions.length) &&
          rule.config.conditions.currentState.groups.every(({ conditions }) => !conditions.length) &&
          targetRule.config.conditions.eventSnapshot.groups.every(({ conditions }) => !conditions.length) &&
          targetRule.config.conditions.currentState.groups.every(({ conditions }) => !conditions.length),
      }] : []);
  }));
  const adjacency = new Map<number, typeof edges>();
  for (const edge of edges) adjacency.set(edge.from, [...adjacency.get(edge.from) ?? [], edge]);
  const found = new Map<string, typeof edges>();
  function walk(node: number, stack: number[], path: typeof edges[number][]) {
    for (const edge of adjacency.get(node) ?? []) {
      const at = stack.indexOf(edge.to);
      if (at >= 0) {
        const cycle = [...path.slice(at), edge];
        const key = cycle.map(({ from, to }) => `${from}>${to}`).sort().join('|');
        found.set(key, cycle);
      } else if (stack.length < 20) walk(edge.to, [...stack, edge.to], [...path, edge]);
    }
  }
  for (const node of adjacency.keys()) walk(node, [node], []);
  return [...found.values()].map((cycle) => ({
    code: cycle.every(({ deterministic }) => deterministic) ? 'BLOCKING_CYCLE' : 'POTENTIAL_CYCLE',
    apps: [...new Set(cycle.map(({ appId }) => appId))],
  }));
}

@Injectable()
export class AutomationService {
  constructor(private readonly schema: AppSchemaService, private readonly authorization: AuthorizationService,
    private readonly recordWrites: RecordService, private readonly workflowRuntime: WorkflowRuntimeService) {}

  // P3-D wave 1: webhook dependencies (DNS resolver, HTTP transport,
  // jitter source) are injectable for tests; production uses the
  // defaults from automation-webhook.ts. A plain field, not a
  // constructor parameter, so Nest DI wiring is unchanged.
  webhookDeps: AutomationWebhookDeps = {};

  // J5 wave 1: connector dependencies (Graph/Entra transport) are
  // injectable for tests, mirroring webhookDeps; production uses the
  // defaults from connectors.ts.
  connectorDeps: ConnectorDeps = {};

  list(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      return tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
      )).orderBy(automationRules.createdAt);
    });
  }

  create(context: TenantContext, appId: string, input: z.infer<typeof createRuleInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const app = await this.schema.managedApp(tx, context, appId);
      const fields = await this.schema.getFields(tx, context, appId, app.publishedSchemaVersion);
      this.validateConfig(input.config, fields);
      const [rule] = await tx.insert(automationRules).values({
        tenantId: context.tenantId, appId, name: input.name, createdBy: context.userId,
      }).returning();
      const [version] = await tx.insert(automationRuleVersions).values({
        tenantId: context.tenantId, appId, ruleId: rule.id, version: 1, schemaVersion: 1,
        sourceSchemaVersion: app.publishedSchemaVersion,
        trigger: input.config.trigger, conditions: input.config.conditions, actions: input.config.actions,
        groupName: input.config.group ?? null,
        createdBy: context.userId,
      }).returning();
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId: rule.id, ruleVersion: version.version,
        actorId: context.userId, action: 'RULE_CREATED',
      });
      return { rule, version: { ...version, config: input.config } };
    });
  }

  saveDraft(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof draftInput>) {
    return withTenantTransaction(context, async (tx) => {
      const app = await this.schema.managedApp(tx, context, appId);
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId), eq(automationRules.id, ruleId),
        isNull(automationRules.archivedAt),
      )).for('update');
      if (!rule) throw new NotFoundException('Unknown automation rule');
      const fields = await this.schema.getFields(tx, context, appId, app.publishedSchemaVersion);
      this.validateConfig(input.config, fields);
      const [latest] = await tx.select({ version: automationRuleVersions.version }).from(automationRuleVersions).where(and(
        eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.ruleId, ruleId),
      )).orderBy(sql`${automationRuleVersions.version} DESC`).limit(1);
      const versionNumber = (latest?.version ?? 0) + 1;
      const [version] = await tx.insert(automationRuleVersions).values({
        tenantId: context.tenantId, appId, ruleId, version: versionNumber, schemaVersion: input.config.schemaVersion,
        sourceSchemaVersion: app.publishedSchemaVersion,
        trigger: input.config.trigger, conditions: input.config.conditions, actions: input.config.actions,
        groupName: input.config.group ?? null,
        createdBy: context.userId,
      }).returning();
      await tx.update(automationRules).set({ updatedAt: sql`clock_timestamp()` }).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId), eq(automationRules.id, ruleId),
      ));
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: versionNumber,
        actorId: context.userId, action: 'RULE_UPDATED',
      });
      return { ...version, config: input.config };
    });
  }

  grant(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof grantInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const version = await this.readVersion(tx, context, appId, ruleId, input.version);
      await this.schema.managedApp(tx, context, input.sourceAppId);
      const { fields, access: sourceAccess } = await this.schema.access(tx, context, input.sourceAppId, 'view');
      const fieldIds = new Set(fields.map(({ fieldId }) => fieldId));
      if (input.readableFieldIds.some((id) => !fieldIds.has(id))) throw new BadRequestException('Unknown readable field');
      if (input.readableFieldIds.some((id) => !this.authorization.fieldDecision(sourceAccess, id, 'view').allowed)) {
        throw new BadRequestException('A source field is not readable by the granting administrator');
      }
      for (const targetId of input.targetAppIds) {
        await this.schema.managedApp(tx, context, targetId);
        const { fields: targetFields, access: targetAccess } = await this.schema.access(tx, context, targetId, 'edit');
        const valid = new Set(targetFields.map(({ fieldId }) => fieldId));
        if (input.writableFieldIds.some((id) => !valid.has(id))) throw new BadRequestException('Unknown writable field');
        if (input.writableFieldIds.some((id) => !this.authorization.fieldDecision(targetAccess, id, 'edit').allowed)) {
          throw new BadRequestException('A target field is not writable by the granting administrator');
        }
      }
      if (input.sourceAppId !== appId) {
        throw new BadRequestException('The trigger source must be the rule application');
      }
      const [grant] = await tx.insert(automationGrants).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: input.version, sourceAppId: input.sourceAppId,
        readableFieldIds: input.readableFieldIds, targetAppIds: input.targetAppIds,
        writableFieldIds: input.writableFieldIds, allowedOperations: input.allowedOperations,
        approvedBy: context.userId,
      }).onConflictDoUpdate({
        target: [automationGrants.tenantId, automationGrants.ruleId, automationGrants.ruleVersion],
        set: {
          sourceAppId: input.sourceAppId, readableFieldIds: input.readableFieldIds,
          targetAppIds: input.targetAppIds, writableFieldIds: input.writableFieldIds,
          allowedOperations: input.allowedOperations, approvedBy: context.userId,
          approvedAt: sql`clock_timestamp()`, revokedAt: null, revokedBy: null,
        },
      }).returning();
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: input.version,
        actorId: context.userId, action: 'GRANT_APPROVED',
        details: { sourceAppId: input.sourceAppId, targetAppIds: input.targetAppIds,
          readableFieldIds: input.readableFieldIds, writableFieldIds: input.writableFieldIds,
          allowedOperations: input.allowedOperations },
      });
      // Contract II B-03: a fresh grant approval is the reauthorization act
      // that clears a latched authorization pause.
      const [resumed] = await tx.update(automationRules).set({
        authPausedAt: null, authPauseReason: null, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
        eq(automationRules.id, ruleId), sql`${automationRules.authPausedAt} IS NOT NULL`))
        .returning({ id: automationRules.id });
      if (resumed) {
        await tx.insert(automationAuditEvents).values({
          tenantId: context.tenantId, appId, ruleId, ruleVersion: input.version,
          actorId: context.userId, action: 'AUTHORIZATION_RESUMED', details: {},
        });
      }
      // P3-C cadence: re-approving a grant for the enabled rule's current
      // version revives its plan (it was invalidated on revoke).
      const [ruleForPlan] = await tx.select({ enabled: automationRules.enabled, currentVersion: automationRules.currentVersion })
        .from(automationRules).where(and(eq(automationRules.tenantId, context.tenantId),
          eq(automationRules.appId, appId), eq(automationRules.id, ruleId)));
      if (ruleForPlan?.enabled && ruleForPlan.currentVersion === input.version) {
        const version = await this.readVersion(tx, context, appId, ruleId, input.version);
        await this.refreshCadencePlan(tx, context.tenantId, appId, ruleId, version);
        // P3-C date-relative: a fresh grant revives planning too -- the
        // backfill (re)scan regenerates the version's per-record plans.
        await this.ensureDateBackfill(tx, context.tenantId, appId, ruleId, version);
      }
      return grant;
    });
  }

  revoke(context: TenantContext, appId: string, ruleId: string, grantId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [grant] = await tx.update(automationGrants).set({ revokedAt: sql`clock_timestamp()`, revokedBy: context.userId })
        .where(and(eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.appId, appId),
          eq(automationGrants.ruleId, ruleId), eq(automationGrants.id, grantId), isNull(automationGrants.revokedAt)))
        .returning();
      if (!grant) throw new NotFoundException('Active automation grant not found');
      // P3-C cadence: revoking the grant kills that version's plan.
      await this.invalidateCadencePlans(tx, context.tenantId, ruleId, 'grant-revoked', { onlyVersion: grant.ruleVersion });
      await this.invalidateDateRelativePlans(tx, context.tenantId, ruleId, 'grant-revoked', { onlyVersion: grant.ruleVersion });
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: grant.ruleVersion,
        actorId: context.userId, action: 'GRANT_REVOKED',
      });
      return { revoked: true };
    });
  }

  preflight(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof versionInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const version = await this.readVersion(tx, context, appId, ruleId, input.version);
      const ruleConfig = this.configOf(version);
      const problems = await this.validateVersion(tx, context, appId, version);
      const existing = await tx.select({
        appId: automationRules.appId, trigger: automationRuleVersions.trigger,
        conditions: automationRuleVersions.conditions, actions: automationRuleVersions.actions,
      }).from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.enabled, true), isNull(automationRules.archivedAt)));
      const cycles = cycleFindings([...existing.map((item) => ({ appId: item.appId, config: {
        schemaVersion: 1, trigger: item.trigger, conditions: item.conditions, actions: item.actions,
      } as AutomationRuleConfig })),
        { appId, config: ruleConfig }]);
      const findings = [...problems, ...cycles.map((cycle) => ({
        ...cycle, severity: cycle.code === 'BLOCKING_CYCLE' ? 'BLOCKING' as const : 'WARNING' as const,
      }))];
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: version.version,
        actorId: context.userId, action: 'PREFLIGHT', details: { findings },
      });
      return { publishable: !findings.some((finding) => finding.code === 'BLOCKING_CYCLE' || finding.severity === 'BLOCKING'),
        findings, cycles };
    });
  }

  publish(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof versionInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const version = await this.readVersion(tx, context, appId, ruleId, input.version);
      if (version.status === 'published') throw new ConflictException('Published automation versions are immutable');
      const findings = await this.validateVersion(tx, context, appId, version);
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, ruleId),
        eq(automationGrants.ruleVersion, input.version), isNull(automationGrants.revokedAt),
      ));
      if (!grant) findings.push({ code: 'GRANT_REQUIRED', severity: 'BLOCKING' });
      const current = await tx.select({
        appId: automationRules.appId, trigger: automationRuleVersions.trigger,
        conditions: automationRuleVersions.conditions, actions: automationRuleVersions.actions,
      }).from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.enabled, true), isNull(automationRules.archivedAt)));
      const cycles = cycleFindings([...current.map((item) => ({ appId: item.appId, config: {
        schemaVersion: 1, trigger: item.trigger, conditions: item.conditions, actions: item.actions,
      } as AutomationRuleConfig })),
        { appId, config: this.configOf(version) }]);
      findings.push(...cycles.map((cycle) => ({
        ...cycle, severity: cycle.code === 'BLOCKING_CYCLE' ? 'BLOCKING' as const : 'WARNING' as const,
      })));
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: input.version,
        actorId: context.userId, action: 'PREFLIGHT', details: { findings },
      });
      if (findings.some(({ severity, code }) => severity === 'BLOCKING' || code === 'BLOCKING_CYCLE')) {
        throw new ConflictException({ message: 'Automation preflight has blocking findings', findings });
      }
      const [published] = await tx.update(automationRuleVersions).set({
        status: 'published', publishedBy: context.userId, publishedAt: sql`clock_timestamp()`,
      }).where(and(eq(automationRuleVersions.tenantId, context.tenantId),
        eq(automationRuleVersions.ruleId, ruleId), eq(automationRuleVersions.version, input.version),
        eq(automationRuleVersions.status, 'draft'))).returning();
      await tx.update(automationRules).set({ currentVersion: input.version, enabled: false, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId), eq(automationRules.id, ruleId)));
      // P3-C cadence: a version change supersedes the old version's plan;
      // the newly published version gets its own plan row (consumption is
      // additionally gated on the rule being enabled, which publish just
      // cleared, so nothing can fire until enable).
      await this.invalidateCadencePlans(tx, context.tenantId, ruleId, 'version-superseded', { exceptVersion: input.version });
      await this.refreshCadencePlan(tx, context.tenantId, appId, ruleId, published);
      // P3-C date-relative: the superseded version's per-record plans die
      // with it; the new version backfills its own plans from scratch.
      await this.invalidateDateRelativePlans(tx, context.tenantId, ruleId, 'version-superseded', { exceptVersion: input.version });
      await this.ensureDateBackfill(tx, context.tenantId, appId, ruleId, published);
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: input.version,
        actorId: context.userId, action: 'PUBLISHED', details: { warnings: findings },
      });
      return { version: published, warnings: findings.filter(({ severity }) => severity === 'WARNING') };
    });
  }

  enable(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof enableInput>,
    guard?: (tx: TenantTransaction) => Promise<void>) {
    return withTenantTransaction(context, async (tx) => {
      // Optional caller guard inside this transaction, before any state
      // change: the app-webhook switch binds its ownership check here so
      // check-and-mutate are atomic (P1-03-R3) -- the guard's row lock is
      // held until the rule state change commits.
      if (guard) await guard(tx);
      await this.schema.managedApp(tx, context, appId);
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId), eq(automationRules.id, ruleId),
      )).for('update');
      if (!rule?.currentVersion) throw new ConflictException('Publish the rule before enabling it');
      if (input.enabled) {
        const [grant] = await tx.select({ id: automationGrants.id }).from(automationGrants).where(and(
          eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, ruleId),
          eq(automationGrants.ruleVersion, rule.currentVersion), isNull(automationGrants.revokedAt),
        ));
        if (!grant) throw new ConflictException('An active automation grant is required');
        const version = await this.readVersion(tx, context, appId, ruleId, rule.currentVersion);
        const findings = await this.validateVersion(tx, context, appId, version);
        if (findings.some(({ severity }) => severity === 'BLOCKING')) {
          throw new ConflictException({ message: 'Automation preflight has blocking findings', findings });
        }
      }
      await tx.update(automationRules).set({ enabled: input.enabled, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId), eq(automationRules.id, ruleId)));
      // P3-C cadence: enabling (re)creates the current version's plan;
      // disabling invalidates it so a disabled rule can never fire.
      if (input.enabled) {
        const version = await this.readVersion(tx, context, appId, ruleId, rule.currentVersion);
        await this.refreshCadencePlan(tx, context.tenantId, appId, ruleId, version);
        await this.ensureDateBackfill(tx, context.tenantId, appId, ruleId, version);
      } else {
        await this.invalidateCadencePlans(tx, context.tenantId, ruleId, 'rule-disabled');
        await this.invalidateDateRelativePlans(tx, context.tenantId, ruleId, 'rule-disabled');
      }
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: rule.currentVersion,
        actorId: context.userId, action: input.enabled ? 'ENABLED' : 'DISABLED',
      });
      return { enabled: input.enabled };
    });
  }

  archive(context: TenantContext, appId: string, ruleId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [rule] = await tx.update(automationRules).set({
        enabled: false, archivedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
        eq(automationRules.id, ruleId), isNull(automationRules.archivedAt))).returning();
      if (!rule) throw new NotFoundException('Active automation rule not found');
      await this.invalidateCadencePlans(tx, context.tenantId, ruleId, 'rule-archived');
      await this.invalidateDateRelativePlans(tx, context.tenantId, ruleId, 'rule-archived');
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: rule.currentVersion,
        actorId: context.userId, action: 'RULE_ARCHIVED',
      });
      return { archived: true };
    });
  }

  dryRun(context: TenantContext, appId: string, ruleId: string,
    input: z.infer<typeof versionInput> & { recordId: string }) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const version = await this.readVersion(tx, context, appId, ruleId, input.version);
      const cfg = this.configOf(version);
      const { fields, access } = await this.schema.access(tx, context, appId, 'view');
      const fieldById = new Map(fields.map((field) => [field.fieldId, field]));
      const configured = [...fieldsFor(cfg)];
      const unreadable = configured.filter((id) =>
        !fieldById.has(id) || !this.authorization.fieldDecision(access, id, 'view').allowed);
      if (unreadable.length) throw new BadRequestException({
        message: 'Rule fields are not readable by the current operator', fieldIds: unreadable,
      });
      const [row] = await tx.select().from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, input.recordId),
        isNull(records.deletedAt), this.authorization.recordScope(access, 'view'),
      ));
      if (!row) throw new NotFoundException('Record not found or not readable');
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, ruleId),
        eq(automationGrants.ruleVersion, input.version), isNull(automationGrants.revokedAt),
      ));
      const authorized = Boolean(grant && grant.sourceAppId === appId &&
        configured.every((id) => grant.readableFieldIds.includes(id)) &&
        cfg.actions.every((action) => grant.allowedOperations.includes(action.type) &&
          (!action.targetAppId || grant.targetAppIds.includes(action.targetAppId)) &&
          (action.targetFieldIds ?? []).every((id) => grant.writableFieldIds.includes(id))));
      const snapshotMatches = !cfg.trigger.eventType.startsWith('workflow.') &&
        evaluateGroup(row.data, cfg.conditions.eventSnapshot, []);
      const currentMatches = evaluateGroup(row.data, cfg.conditions.currentState, []);
      const triggerMatches = cfg.trigger.eventType === 'record.created' ? true
        : cfg.trigger.eventType === 'schedule.fixed' ? true
        : cfg.trigger.eventType === 'record.updated' && cfg.trigger.fieldId && 'newValue' in cfg.trigger
          ? !compare(valueAt(row.data, cfg.trigger.fieldId), cfg.trigger.newValue) ? false
            : 'oldValue' in cfg.trigger ? null : true
          : false;
      const boundFields = await this.schema.getFields(tx, context, appId, version.sourceSchemaVersion);
      const boundTypes = new Map(boundFields.map(({ fieldId, type }) => [fieldId, type]));
      const fieldVersionValid = configured.every((id) => boundTypes.get(id) === fieldById.get(id)?.type);
      const record = serializeRecord(row);
      const readableIds = new Set(configured);
      const actionPlans: Record<string, unknown>[] = [];
      for (const action of cfg.actions) {
        if (action.type === 'NOTIFY') {
          const previewFields = [...new Set([...templateFieldIds(action.notify?.title), ...templateFieldIds(action.notify?.body)])];
          const previewCandidates = await this.resolveNotifyRecipients(tx, context.tenantId, appId, record, action.notify ?? {});
          const previewAccepted = await this.authorizedNotifyRecipients(tx, context.tenantId, appId, record, previewCandidates, previewFields);
          actionPlans.push({ actionId: action.actionId, type: action.type,
            recipients: previewAccepted.map(({ userId }) => userId),
            title: renderTemplate(action.notify?.title ?? '', record.data, readableIds),
            body: renderTemplate(action.notify?.body ?? '', record.data, readableIds) });
        } else if (action.type === 'UPDATE_FIELDS') {
          actionPlans.push({ actionId: action.actionId, type: action.type,
            updates: (action.updates ?? []).map((update) => {
              try {
                const plan = this.planFieldUpdate(fields, record, update);
                return { fieldId: update.fieldId, mode: update.mode,
                  from: record.data[update.fieldId] ?? null, to: plan.value ?? null, changed: plan.changed };
              } catch (error) {
                return { fieldId: update.fieldId, mode: update.mode,
                  error: error instanceof Error ? error.message : String(error) };
              }
            }) });
        } else if (action.type === 'CREATE_RECORD') {
          actionPlans.push({ actionId: action.actionId, type: action.type, targetAppId: action.targetAppId,
            data: this.planCreateData(record, action) });
        } else if (action.type === 'ADVANCE_WORKFLOW') {
          actionPlans.push({ actionId: action.actionId, type: action.type,
            workflowActionId: action.workflowActionId, currentStatus: row.status ?? null,
            note: 'Workflow state, automation opt-in and action conditions are re-evaluated at execution time.' });
        } else if (action.type === 'WEBHOOK') {
          const [endpoint] = action.webhook?.endpointId ? await tx.select().from(automationWebhookEndpoints)
            .where(and(eq(automationWebhookEndpoints.tenantId, context.tenantId),
              eq(automationWebhookEndpoints.id, action.webhook.endpointId))) : [];
          actionPlans.push({ actionId: action.actionId, type: action.type,
            endpointId: action.webhook?.endpointId ?? null,
            endpointUrl: endpoint?.url ?? null, policy: endpoint?.policy ?? null,
            endpointValidated: endpoint ? endpoint.validatedUrlHash === webhookUrlHash(endpoint.url) : false,
            payloadPreview: { recordId: row.id,
              fields: Object.keys(record.data).filter((id) => (grant?.readableFieldIds ?? []).includes(id)) },
            note: 'Dry run never calls the endpoint. A real run enqueues a durable delivery; ' +
              'the webhook worker performs the HTTP call asynchronously.' });
        } else if (action.type.startsWith('CONNECTOR_')) {
          // J5: connector dry-run preview renders the templates under the
          // same masking rules as execution and reports the connection
          // state; it never calls the provider.
          const connector = action.connector;
          const [connection] = connector?.connectionId ? await tx.select({
            id: connectorConnections.id, service: connectorConnections.service,
            status: connectorConnections.status, name: connectorConnections.name,
          }).from(connectorConnections).where(and(
            eq(connectorConnections.tenantId, context.tenantId),
            eq(connectorConnections.id, connector.connectionId))) : [];
          actionPlans.push({ actionId: action.actionId, type: action.type,
            connectionId: connector?.connectionId ?? null,
            connectionName: connection?.name ?? null,
            connectionStatus: connection?.status ?? null,
            ...(action.type === 'CONNECTOR_TEAMS_POST' ? {
              teamId: connector?.teamId ?? null, channelId: connector?.channelId ?? null,
              message: renderTemplate(connector?.message ?? '', record.data, readableIds),
            } : {
              subject: renderTemplate(connector?.subject ?? '', record.data, readableIds),
            }),
            note: 'Dry run never calls the provider. A real run performs the Microsoft Graph call inside the run.' });
        } else {
          actionPlans.push({ actionId: action.actionId, type: action.type,
            note: 'Action type has no dry-run planner.' });
        }
      }
      return {
        dryRun: true, sideEffects: false,
        // P3-C C-3 disclosure: a dry run is a zero-side-effect preview and
        // deliberately writes NO audit event and no run history (brief
        // appendix 2, F8). The preview result is returned synchronously to
        // the operator only; `auditTrail: 'none'` states that in the API.
        auditTrail: 'none' as const,
        eventType: cfg.trigger.eventType, recordId: row.id,
        triggerMatches, snapshotMatches, currentMatches, fieldVersionValid, authorized,
        wouldRun: triggerMatches === true && snapshotMatches && currentMatches && fieldVersionValid && authorized,
        actions: cfg.actions.map(({ actionId, type, targetAppId, targetFieldIds }) => ({
          actionId, type, targetAppId: targetAppId ?? appId, targetFieldIds: targetFieldIds ?? [], executed: false,
        })),
        actionPlans,
        boundaries: 'Dry run resolves recipients and field changes against the current record only; ' +
          'grants, workflow state and conditions are re-checked at execution time. ' +
          'A dry run writes no audit event and leaves no run history: it is a zero-side-effect preview.',
        warning: cfg.trigger.eventType.startsWith('workflow.')
          ? 'Workflow event dry-run requires a persisted workflow event; this record-only preview does not simulate one.' : null,
      };
    });
  }

  listPausedChains(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      const rows = await tx.select({ chain: automationProblemChains })
        .from(automationProblemChains)
        .innerJoin(automationRuns, and(
          eq(automationRuns.tenantId, automationProblemChains.tenantId),
          eq(automationRuns.id, automationProblemChains.lastRunId),
        ))
        .where(and(
          eq(automationProblemChains.tenantId, context.tenantId),
          eq(automationRuns.appId, appId),
          isNull(automationProblemChains.resumedAt),
        ));
      return rows.map(({ chain }) => chain);
    });
  }

  resumePausedChain(context: TenantContext, appId: string, rootCausationId: string) {
    return withTenantTransaction(context, async (tx) => {
      const [chain] = await tx.select().from(automationProblemChains).where(and(
        eq(automationProblemChains.tenantId, context.tenantId),
        eq(automationProblemChains.rootCausationId, rootCausationId),
        isNull(automationProblemChains.resumedAt),
      )).for('update');
      if (!chain) throw new NotFoundException('Active paused automation problem chain not found');
      if (chain.lastRunId) {
        const [lastRun] = await tx.select({ appId: automationRuns.appId }).from(automationRuns).where(and(
          eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, chain.lastRunId),
        ));
        if (!lastRun || lastRun.appId !== appId) {
          throw new NotFoundException('Active paused automation problem chain not found');
        }
      }
      await tx.update(automationProblemChains).set({
        resumedAt: sql`clock_timestamp()`, resumedBy: context.userId,
      }).where(and(
        eq(automationProblemChains.tenantId, context.tenantId),
        eq(automationProblemChains.rootCausationId, rootCausationId),
        isNull(automationProblemChains.resumedAt),
      ));
      if (chain.lastRunId) {
        const [run] = await tx.select().from(automationRuns).where(and(
          eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, chain.lastRunId),
        ));
        if (run) await tx.insert(automationAuditEvents).values({
          tenantId: context.tenantId, appId: run.appId, ruleId: run.ruleId, ruleVersion: run.ruleVersion,
          actorId: context.userId, action: 'CHAIN_RESUMED',
          details: { rootCausationId, reason: chain.reason },
        });
      }
      return { resumed: true, rootCausationId };
    });
  }

  // P3-C C-3 throttle check: true when a guardrail audit row for the same
  // (tenant, app, rule, action) already exists inside the throttle window.
  private async guardrailAuditThrottled(tx: TenantTransaction, tenantId: string,
    appId: string, ruleId: string, action: 'RATE_LIMITED' | 'BACKLOG_LIMITED') {
    const recent = await tx.execute(sql`
      SELECT 1 AS hit FROM automation_audit_events
      WHERE tenant_id=${tenantId} AND app_id=${appId} AND rule_id=${ruleId} AND action=${action}
        AND occurred_at >= clock_timestamp() - (${AUTOMATION_GUARDRAIL_AUDIT_WINDOW_MS} * interval '1 millisecond')
      LIMIT 1
    `);
    return recent.rows.length > 0;
  }

  async processOutbox(context: TenantContext, limit = 100) {
    // One authoritative start time for every run this pass creates;
    // run.startedAt is written from it explicitly, not the DB default.
    const now = new Date();
    return withTenantTransaction(context, async (tx) => {
      const events = await tx.execute(sql`
        SELECT o.event_id AS "eventId", o.app_id AS "appId", o.topic, o.root_causation_id AS "rootCausationId",
          o.parent_run_id AS "parentRunId", o.causation_depth AS "causationDepth",
          o.origin_rule_id AS "originRuleId", o.origin_action_id AS "originActionId",
          e.record_id AS "recordId", e.record_revision AS "recordRevision", e.schema_version AS "schemaVersion",
          e.kind, e.snapshot_data AS "snapshotData", e.changes,
          w.from_state_id AS "fromStateId", w.to_state_id AS "toStateId",
          w.event_type AS "workflowEventType", (w.event_id IS NOT NULL) AS "isWorkflow"
        FROM outbox o JOIN record_events e
          ON e.tenant_id=o.tenant_id AND e.app_id=o.app_id AND e.event_id=o.event_id
        LEFT JOIN workflow_events w
          ON w.tenant_id=o.tenant_id AND w.app_id=o.app_id AND w.event_id=o.event_id
        WHERE o.tenant_id=${context.tenantId} AND o.automation_processed_at IS NULL
          AND o.topic NOT LIKE 'record.WORKFLOW_REPAIR'
        ORDER BY o.created_at, o.event_id
        LIMIT ${limit} FOR UPDATE OF o SKIP LOCKED
      `);
      const rows = events.rows as {
        eventId: string; appId: string; topic: string; rootCausationId: string | null; parentRunId: string | null;
        causationDepth: number; originRuleId: string | null; originActionId: string | null; recordId: string;
        recordRevision: number; schemaVersion: number; kind: string; snapshotData: Record<string, unknown>;
        changes: Change[]; fromStateId: string | null;
        toStateId: string | null; workflowEventType: 'transitioned' | 'rejected' | null; isWorkflow: boolean;
      }[];
      let createdRuns = 0;
      for (const event of rows) {
        const eventType = event.isWorkflow && event.kind === 'workflow-action'
          ? event.workflowEventType === 'rejected' ? 'workflow.rejected' : 'workflow.transitioned'
            : ({ created: 'record.created', updated: 'record.updated', deleted: 'record.deleted' } as Record<string, string>)[event.kind];
        if (eventType && !(eventType === 'record.updated' && event.changes.length === 0)) {
          const candidates = await tx.select({
            rule: automationRules, version: automationRuleVersions, grant: automationGrants,
          }).from(automationRules).innerJoin(automationRuleVersions, and(
            eq(automationRuleVersions.tenantId, automationRules.tenantId), eq(automationRuleVersions.appId, automationRules.appId),
            eq(automationRuleVersions.ruleId, automationRules.id), eq(automationRuleVersions.version, automationRules.currentVersion),
          )).innerJoin(automationGrants, and(
            eq(automationGrants.tenantId, automationRules.tenantId), eq(automationGrants.ruleId, automationRules.id),
            eq(automationGrants.ruleVersion, automationRuleVersions.version),
          )).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, event.appId),
            eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
            isNull(automationRules.authPausedAt),
            eq(automationRuleVersions.status, 'published')));
          // P3-C date-relative: record lifecycle events maintain the
          // per-record plans of every enabled date-relative rule on this
          // app (create -> generate, date change -> invalidate + regen,
          // delete -> invalidate). This is plan maintenance only: it
          // never creates runs, and it is deliberately placed before the
          // guardrail deferrals below so a rate/backlog pause cannot lose
          // a plan update (the event itself stays unprocessed and the
          // sync is idempotent when the pass repeats).
          if (eventType === 'record.created' || eventType === 'record.updated' || eventType === 'record.deleted') {
            for (const candidate of candidates) {
              const candidateCfg = this.configOf(candidate.version);
              if (candidateCfg.trigger.eventType !== 'schedule.dateRelative' || candidate.grant.revokedAt) continue;
              await this.syncDateRelativePlanForEvent(tx, context.tenantId, candidate, event);
            }
          }
            const rootCausationId = event.rootCausationId ?? event.eventId;
            const [paused] = await tx.select().from(automationProblemChains).where(and(
              eq(automationProblemChains.tenantId, context.tenantId),
              eq(automationProblemChains.rootCausationId, rootCausationId),
              isNull(automationProblemChains.resumedAt),
            ));
            if (paused) {
              await tx.update(outbox).set({ automationProcessedAt: sql`clock_timestamp()` })
                .where(and(eq(outbox.tenantId, context.tenantId), eq(outbox.appId, event.appId), eq(outbox.eventId, event.eventId)));
              continue;
            }
            const recentRuns = await tx.execute(sql`
              SELECT count(*)::int AS count
              FROM automation_runs
              WHERE tenant_id=${context.tenantId}
                AND started_at >= clock_timestamp() - interval '60 seconds'
            `);
            const runCount = Number((recentRuns.rows[0] as { count: number }).count ?? 0);
            if (runCount >= AUTOMATION_TENANT_RUN_RATE_LIMIT) {
              for (const candidate of candidates) {
                if (await this.guardrailAuditThrottled(tx, context.tenantId, candidate.rule.appId, candidate.rule.id, 'RATE_LIMITED')) continue;
                await tx.insert(automationAuditEvents).values({
                  tenantId: context.tenantId, appId: candidate.rule.appId, ruleId: candidate.rule.id,
                  ruleVersion: candidate.version.version, ...auditActor(context), action: 'RATE_LIMITED',
                  details: { rootCausationId, eventId: event.eventId, limit: AUTOMATION_TENANT_RUN_RATE_LIMIT, windowMs: AUTOMATION_TENANT_RUN_RATE_WINDOW_MS },
                });
              }
              continue;
            }
            const backlog = await tx.execute(sql`
              SELECT
                (SELECT count(*)::int FROM automation_runs
                  WHERE tenant_id=${context.tenantId} AND status IN ('QUEUED','RUNNING')) +
                (SELECT count(*)::int FROM outbox
                  WHERE tenant_id=${context.tenantId} AND automation_processed_at IS NULL) AS count
            `);
            const pendingCount = Number((backlog.rows[0] as { count: number }).count ?? 0);
            if (pendingCount > AUTOMATION_TENANT_PENDING_LIMIT) {
              for (const candidate of candidates) {
                if (await this.guardrailAuditThrottled(tx, context.tenantId, candidate.rule.appId, candidate.rule.id, 'BACKLOG_LIMITED')) continue;
                await tx.insert(automationAuditEvents).values({
                  tenantId: context.tenantId, appId: candidate.rule.appId, ruleId: candidate.rule.id,
                  ruleVersion: candidate.version.version, ...auditActor(context), action: 'BACKLOG_LIMITED',
                  details: { rootCausationId, eventId: event.eventId, pendingCount, limit: AUTOMATION_TENANT_PENDING_LIMIT },
                });
              }
              continue;
            }
          for (const candidate of candidates) {
            const cfg = this.configOf(candidate.version);
            const triggerChange = cfg.trigger.fieldId && event.changes.find((change) => change.fieldId === cfg.trigger.fieldId);
            if (cfg.trigger.eventType !== eventType ||
              cfg.trigger.fieldId && (!triggerChange ||
                'oldValue' in cfg.trigger && !(triggerChange.oldPresent === true || triggerChange.oldValue !== null) ||
                'oldValue' in cfg.trigger && !compare(triggerChange.oldValue, cfg.trigger.oldValue) ||
                'newValue' in cfg.trigger && !(triggerChange.newPresent === true || triggerChange.newValue !== null) ||
                'newValue' in cfg.trigger && !compare(triggerChange.newValue, cfg.trigger.newValue)) ||
              cfg.trigger.fromStateId && cfg.trigger.fromStateId !== event.fromStateId ||
              cfg.trigger.toStateId && cfg.trigger.toStateId !== event.toStateId) continue;
            const eventSnapshotPass = evaluateGroup(event.snapshotData, cfg.conditions.eventSnapshot, event.changes);
            const [sourceApp] = await tx.select().from(apps).where(and(
              eq(apps.tenantId, context.tenantId), eq(apps.id, event.appId), isNull(apps.deletedAt), isNull(apps.archivedAt),
            ));
            const currentFields = sourceApp ? await this.schema.getFields(tx, context, event.appId, sourceApp.publishedSchemaVersion) : [];
            const currentFieldIds = new Set(currentFields.map(({ fieldId }) => fieldId));
            const relevantIds = fieldsFor(cfg);
            const boundFields = await this.schema.getFields(tx, context, event.appId, candidate.version.sourceSchemaVersion);
            const eventFields = await this.schema.getFields(tx, context, event.appId, event.schemaVersion);
            const fieldTypeById = (definitions: FieldDefinition[]) => new Map(definitions.map(({ fieldId, type }) => [fieldId, type]));
            const boundTypes = fieldTypeById(boundFields);
            const eventTypesById = fieldTypeById(eventFields);
            const currentTypes = fieldTypeById(currentFields);
            const fieldVersionValid = [...relevantIds].every((id) =>
              boundTypes.has(id) && eventTypesById.get(id) === boundTypes.get(id) && currentTypes.get(id) === boundTypes.get(id));
            const grant = candidate.grant;
            let grantValid = Boolean(sourceApp && !grant.revokedAt && grant.sourceAppId === event.appId &&
              [...relevantIds].every((id) => grant.readableFieldIds.includes(id)) &&
              cfg.actions.every((action) => grant.allowedOperations.includes(action.type) &&
                (!action.targetAppId || grant.targetAppIds.includes(action.targetAppId)) &&
                (action.targetFieldIds ?? []).every((id) => grant.writableFieldIds.includes(id))));
            let sourceAccess: Awaited<ReturnType<AppSchemaService['access']>>['access'] | undefined;
            if (grantValid) {
              const grantor = { tenantId: context.tenantId, userId: grant.approvedBy };
              try {
                const source = await this.schema.access(tx, grantor, event.appId, 'view');
                sourceAccess = source.access;
                if ([...relevantIds].some((id) => !this.authorization.fieldDecision(source.access, id, 'view').allowed)) {
                  grantValid = false;
                }
                for (const action of cfg.actions) if (action.targetAppId) {
                  const target = await this.schema.access(tx, grantor, action.targetAppId, 'edit');
                  if ((action.targetFieldIds ?? []).some((id) => !this.authorization.fieldDecision(target.access, id, 'edit').allowed)) {
                    grantValid = false;
                  }
                }
              } catch {
                grantValid = false;
              }
            }
            for (const action of cfg.actions) if (action.targetAppId) {
              const [targetApp] = await tx.select().from(apps).where(and(
                eq(apps.tenantId, context.tenantId), eq(apps.id, action.targetAppId),
                isNull(apps.deletedAt), isNull(apps.archivedAt),
              ));
              if (!targetApp) grantValid = false;
              else {
                const targetFields = await this.schema.getFields(tx, context, action.targetAppId, targetApp.publishedSchemaVersion);
                const ids = new Set(targetFields.map(({ fieldId }) => fieldId));
                if ((action.targetFieldIds ?? []).some((id) => !ids.has(id))) grantValid = false;
              }
            }
            const [current] = sourceAccess ? await tx.select().from(records).where(and(
              eq(records.tenantId, context.tenantId), eq(records.appId, event.appId), eq(records.id, event.recordId),
              this.authorization.recordScope(sourceAccess, 'view'),
            )) : [];
            if (!current && sourceApp) grantValid = false;
            const currentPass = Boolean(current && (!current.deletedAt || event.kind === 'deleted') &&
              [...relevantIds].every((id) => currentFieldIds.has(id)) &&
              fieldVersionValid &&
              evaluateGroup(current.data, cfg.conditions.currentState, event.changes) &&
              (!cfg.trigger.fieldId || !('newValue' in cfg.trigger) || compare(valueAt(current.data, cfg.trigger.fieldId), cfg.trigger.newValue)));
            const identity = `${event.appId}:${event.eventId}:${eventType}:${candidate.rule.id}:${candidate.version.version}`;
            const failedRuns = await tx.select({ id: automationRuns.id }).from(automationRuns).where(and(
              eq(automationRuns.tenantId, context.tenantId),
              eq(automationRuns.rootCausationId, event.rootCausationId ?? event.eventId),
              eq(automationRuns.recordId, event.recordId),
              eq(automationRuns.ruleId, candidate.rule.id),
              eq(automationRuns.status, 'FAILED'),
            ));
            const [repeated] = await tx.select({ id: automationRuns.id }).from(automationRuns).where(and(
              eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.rootCausationId, event.rootCausationId ?? event.eventId),
              eq(automationRuns.recordId, event.recordId), eq(automationRuns.ruleId, candidate.rule.id),
            )).limit(1);
            const status = event.causationDepth >= 5 ? 'CHAIN_DEPTH_EXCEEDED'
              : failedRuns.length >= AUTOMATION_PROBLEM_CHAIN_FAILURE_LIMIT ? 'CHAIN_PAUSED'
              : repeated ? 'BLOCKED_CYCLE'
              : !grantValid ? 'SKIPPED_UNAUTHORIZED'
                : !eventSnapshotPass ? 'SKIPPED_CONDITION'
                  : !currentPass ? 'SKIPPED_STALE'
                    : 'EXECUTE';
            const [run] = await tx.insert(automationRuns).values({
              tenantId: context.tenantId, appId: event.appId, ruleId: candidate.rule.id,
              ruleVersion: candidate.version.version, eventId: event.eventId,
              triggerIdentity: `${eventType}:${event.eventId}`, idempotencyKey: identity,
              recordId: event.recordId, rootCausationId: event.rootCausationId ?? event.eventId,
              parentRunId: event.parentRunId, causationDepth: event.causationDepth + 1,
              originRuleId: event.originRuleId, originActionId: event.originActionId,
              status: status === 'EXECUTE' ? 'RUNNING' : status, lastError: null,
              startedAt: now.toISOString(),
              completedAt: status === 'EXECUTE' ? null : sql`clock_timestamp()`,
            }).onConflictDoNothing().returning();
            if (!run) continue;
            createdRuns++;
            if (status === 'CHAIN_DEPTH_EXCEEDED' || status === 'CHAIN_PAUSED') {
              await tx.insert(automationProblemChains).values({
                tenantId: context.tenantId, rootCausationId: event.rootCausationId ?? event.eventId,
                reason: status === 'CHAIN_DEPTH_EXCEEDED'
                  ? 'CAUSATION_DEPTH_EXCEEDED'
                  : `REPEATED_FAILURES_LIMIT_${AUTOMATION_PROBLEM_CHAIN_FAILURE_LIMIT}`,
                lastRunId: run.id,
              }).onConflictDoNothing();
              // P3-C C-2: CHAIN_PAUSED is a real audit action from here --
              // every chain pause (repeated failures or depth limit) writes
              // exactly one audit row, keyed to the run that paused it.
              await tx.insert(automationAuditEvents).values({
                tenantId: context.tenantId, appId: event.appId, ruleId: candidate.rule.id,
                ruleVersion: candidate.version.version, ...auditActor(context), action: 'CHAIN_PAUSED',
                details: { rootCausationId: event.rootCausationId ?? event.eventId, runId: run.id, reason: status },
              });
              const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
                eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.isAdmin, true), isNull(tenantMembers.disabledAt),
              ));
              for (const { userId } of admins) await tx.insert(notifications).values({
                tenantId: context.tenantId, userId, sourceType: 'SYSTEM',
                ruleKey: 'AUTOMATION_PROBLEM_CHAIN_PAUSED',
                title: 'Automation problem chain paused',
                body: status === 'CHAIN_DEPTH_EXCEEDED'
                  ? 'An automation chain exceeded the five-run depth limit and was paused.'
                  : 'An automation problem chain repeated failures and was paused.',
                sourceEventId: event.eventId, dedupKey: `automation-chain-paused:${event.rootCausationId ?? event.eventId}`,
                eventType: 'AUTOMATION_PROBLEM_CHAIN_PAUSED', targetRole: 'TENANT_ADMIN',
                payload: { runId: run.id, ruleId: candidate.rule.id, reason: status },
                emailState: 'skipped',
              }).onConflictDoNothing();
            }
            if (status === 'SKIPPED_UNAUTHORIZED') {
              await this.latchAuthorizationPause(tx, context, event.appId, candidate.rule.id,
                candidate.version.version);
            }
            const insertedActions: { actionId: string; idempotencyKey: string }[] = [];
            for (const [position, action] of cfg.actions.entries()) {
              const [row] = await tx.insert(automationRunActions).values({
                tenantId: context.tenantId, appId: event.appId, runId: run.id, actionId: action.actionId,
                position, status: status === 'EXECUTE' ? 'PENDING' : 'NOT_EXECUTED',
                idempotencyKey: `${identity}:${action.actionId}`,
                errorCode: status === 'EXECUTE' ? null : status,
                completedAt: status === 'EXECUTE' ? null : sql`clock_timestamp()`,
              }).onConflictDoNothing().returning();
              if (row) insertedActions.push({ actionId: row.actionId, idempotencyKey: row.idempotencyKey });
            }
            if (status === 'EXECUTE') {
              await this.executeActions(tx, { tenantId: context.tenantId, userId: grant.approvedBy }, {
                runId: run.id, appId: event.appId, ruleId: candidate.rule.id,
                rootCausationId: run.rootCausationId, causationDepth: run.causationDepth,
                cfg, record: serializeRecord(current!), eventId: event.eventId,
                actionRows: cfg.actions.flatMap((action) => {
                  const row = insertedActions.find((entry) => entry.actionId === action.actionId);
                  return row ? [{ action, row }] : [];
                }),
                readableFieldIds: grant.readableFieldIds,
              });
            }
            if (status === 'CHAIN_DEPTH_EXCEEDED') {
              const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
                eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.isAdmin, true), isNull(tenantMembers.disabledAt),
              ));
              for (const { userId } of admins) await tx.insert(notifications).values({
                tenantId: context.tenantId, userId, sourceType: 'SYSTEM', ruleKey: 'AUTOMATION_CHAIN_DEPTH_EXCEEDED',
                title: 'Automation chain stopped', body: 'An automation chain exceeded the five-run depth limit.',
                sourceEventId: event.eventId, dedupKey: `automation-chain:${event.rootCausationId ?? event.eventId}:${candidate.rule.id}`,
                eventType: 'AUTOMATION_CHAIN_DEPTH_EXCEEDED', targetRole: 'TENANT_ADMIN',
                payload: { runId: run.id, ruleId: candidate.rule.id }, emailState: 'skipped',
              }).onConflictDoNothing();
            }
          }
        }
        await tx.update(outbox).set({ automationProcessedAt: sql`clock_timestamp()` })
          .where(and(eq(outbox.tenantId, context.tenantId), eq(outbox.appId, event.appId), eq(outbox.eventId, event.eventId)));
      }
      return { events: rows.length, createdRuns };
    });
  }


  // ---------------------------------------------------------------------
  // P3-C fixed cadence (T-3): persistent plans, atomic claiming, missed
  // policy, per-slot batched execution over the SAME action engine, run
  // idempotency keys and guardrails as event runs. No second execution
  // path is introduced: a schedule run differs from an event run only in
  // its trigger identity (schedule:<slot key>[:catchup]) and batch_id.
  // ---------------------------------------------------------------------

  private scheduleConfigOf(cfg: AutomationRuleConfig): FixedScheduleConfig | null {
    if (cfg.trigger.eventType !== 'schedule.fixed' || !cfg.trigger.schedule) return null;
    const schedule = cfg.trigger.schedule;
    return {
      cadence: schedule.cadence, localTime: schedule.localTime, timezone: schedule.timezone,
      weekdays: schedule.weekdays, monthDay: schedule.monthDay,
      missedRunPolicy: schedule.missedRunPolicy ?? 'skip',
    };
  }

  private async refreshCadencePlan(tx: TenantTransaction, tenantId: string, appId: string,
    ruleId: string, version: typeof automationRuleVersions.$inferSelect, now = new Date()) {
    const schedule = this.scheduleConfigOf(this.configOf(version));
    if (!schedule) return null;
    const [existing] = await tx.select().from(automationCadencePlans).where(and(
      eq(automationCadencePlans.tenantId, tenantId), eq(automationCadencePlans.ruleId, ruleId),
      eq(automationCadencePlans.ruleVersion, version.version)));
    const sameConfig = existing && existing.timezone === schedule.timezone &&
      existing.cadence === schedule.cadence && existing.localTime === schedule.localTime &&
      JSON.stringify(existing.weekdays ?? null) === JSON.stringify(schedule.weekdays ?? null) &&
      existing.monthDay === (schedule.monthDay ?? null) &&
      existing.missedRunPolicy === (schedule.missedRunPolicy ?? 'skip');
    // An active plan with the same configuration is left untouched, even
    // when already due: recomputing next-due here would silently drop the
    // pending slot. Refresh only creates, revives (INVALIDATED) or
    // re-bases a plan whose configuration changed.
    if (existing?.status === 'ACTIVE' && sameConfig) return existing;
    const next = nextSlotAfter(schedule, now);
    const [plan] = await tx.insert(automationCadencePlans).values({
      tenantId, appId, ruleId, ruleVersion: version.version,
      timezone: schedule.timezone, cadence: schedule.cadence, localTime: schedule.localTime,
      weekdays: schedule.weekdays ?? null, monthDay: schedule.monthDay ?? null,
      missedRunPolicy: schedule.missedRunPolicy ?? 'skip',
      status: 'ACTIVE', invalidationReason: null,
      nextDueAt: next.utc.toISOString(), nextSlotKey: next.slotKey, claimToken: null, claimedAt: null,
    }).onConflictDoUpdate({
      target: [automationCadencePlans.tenantId, automationCadencePlans.ruleId, automationCadencePlans.ruleVersion],
      set: {
        timezone: schedule.timezone, cadence: schedule.cadence, localTime: schedule.localTime,
        weekdays: schedule.weekdays ?? null, monthDay: schedule.monthDay ?? null,
        missedRunPolicy: schedule.missedRunPolicy ?? 'skip',
        status: 'ACTIVE', invalidationReason: null,
        nextDueAt: next.utc.toISOString(), nextSlotKey: next.slotKey, claimToken: null, claimedAt: null,
        updatedAt: sql`clock_timestamp()`,
      },
    }).returning();
    return plan;
  }

  private async invalidateCadencePlans(tx: TenantTransaction, tenantId: string, ruleId: string,
    reason: string, scope: { exceptVersion?: number; onlyVersion?: number } = {}) {
    await tx.update(automationCadencePlans).set({
      status: 'INVALIDATED', invalidationReason: reason, claimToken: null, claimedAt: null,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(automationCadencePlans.tenantId, tenantId), eq(automationCadencePlans.ruleId, ruleId),
      eq(automationCadencePlans.status, 'ACTIVE'),
      scope.onlyVersion !== undefined ? eq(automationCadencePlans.ruleVersion, scope.onlyVersion) : undefined,
      scope.exceptVersion !== undefined ? sql`${automationCadencePlans.ruleVersion} <> ${scope.exceptVersion}` : undefined,
    ));
  }

  // Lazily (re)create plans for enabled schedule rules whose plan is
  // missing or invalidated while an active grant exists (defensive: the
  // publish/enable/grant hooks normally maintain plans eagerly).
  private async ensureCadencePlans(tx: TenantTransaction, context: TenantContext, now: Date) {
    const candidates = await tx.select({ rule: automationRules, version: automationRuleVersions })
      .from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).innerJoin(automationGrants, and(
        eq(automationGrants.tenantId, automationRules.tenantId),
        eq(automationGrants.ruleId, automationRules.id),
        eq(automationGrants.ruleVersion, automationRuleVersions.version),
        isNull(automationGrants.revokedAt),
      )).where(and(eq(automationRules.tenantId, context.tenantId),
        eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
        isNull(automationRules.authPausedAt),
        eq(automationRuleVersions.status, 'published'),
        sql`${automationRuleVersions.trigger}->>'eventType' = 'schedule.fixed'`));
    for (const { rule, version } of candidates) {
      const [plan] = await tx.select({ id: automationCadencePlans.id, status: automationCadencePlans.status })
        .from(automationCadencePlans).where(and(
          eq(automationCadencePlans.tenantId, context.tenantId),
          eq(automationCadencePlans.ruleId, rule.id), eq(automationCadencePlans.ruleVersion, version.version)));
      if (!plan || plan.status !== 'ACTIVE') {
        await this.refreshCadencePlan(tx, context.tenantId, rule.appId, rule.id, version, now);
      }
    }
  }

  async processSchedules(context: TenantContext, options: {
    now?: Date; batchLimit?: number; claimLeaseMs?: number;
    onTimeGraceMs?: number; backlogAlertThreshold?: number;
  } = {}) {
    const now = options.now ?? new Date();
    const batchLimit = options.batchLimit ?? AUTOMATION_SCHEDULE_BATCH_LIMIT;
    const leaseMs = options.claimLeaseMs ?? AUTOMATION_SCHEDULE_CLAIM_LEASE_MS;
    const graceMs = options.onTimeGraceMs ?? AUTOMATION_SCHEDULE_ON_TIME_GRACE_MS;
    const alertThreshold = options.backlogAlertThreshold ?? AUTOMATION_SCHEDULE_BACKLOG_ALERT_THRESHOLD;
    const totals = { backlog: 0, claimedPlans: 0, resumedSlots: 0, slotsCompleted: 0, slotsSkipped: 0, runsCreated: 0 };

    // Pass 0: plan maintenance, backlog accounting and admin alerting.
    const duePlanIds = await withTenantTransaction(context, async (tx) => {
      await this.ensureCadencePlans(tx, context, now);
      const due = await tx.execute(sql`
        SELECT p.id AS id FROM automation_cadence_plans p
        JOIN automation_rules r ON r.tenant_id = p.tenant_id AND r.id = p.rule_id
        WHERE p.tenant_id = ${context.tenantId} AND p.status = 'ACTIVE'
          AND p.next_due_at <= ${now.toISOString()} AND r.enabled = true AND r.archived_at IS NULL
          AND r.auth_paused_at IS NULL
          AND r.current_version = p.rule_version
        ORDER BY p.next_due_at, p.id
      `);
      totals.backlog = due.rows.length;
      if (totals.backlog > alertThreshold) {
        const recent = await tx.execute(sql`
          SELECT 1 AS hit FROM automation_audit_events
          WHERE tenant_id = ${context.tenantId} AND action = 'SCHEDULE_BACKLOG_ALERT'
            AND occurred_at >= clock_timestamp() - interval '24 hours' LIMIT 1
        `);
        if (!recent.rows.length) {
          const first = due.rows[0] as { id: string };
          const [plan] = await tx.select().from(automationCadencePlans).where(and(
            eq(automationCadencePlans.tenantId, context.tenantId), eq(automationCadencePlans.id, first.id)));
          if (plan) {
            await tx.insert(automationAuditEvents).values({
              tenantId: context.tenantId, appId: plan.appId, ruleId: plan.ruleId, ruleVersion: plan.ruleVersion,
              ...auditActor(context), action: 'SCHEDULE_BACKLOG_ALERT',
              details: { backlog: totals.backlog, threshold: alertThreshold },
            });
            const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
              eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.isAdmin, true),
              isNull(tenantMembers.disabledAt)));
            for (const { userId } of admins) await tx.insert(notifications).values({
              tenantId: context.tenantId, userId, sourceType: 'SYSTEM',
              ruleKey: 'AUTOMATION_SCHEDULE_BACKLOG',
              title: 'Automation schedule backlog is growing',
              body: `${totals.backlog} fixed-schedule plans are due and unprocessed (alert threshold ${alertThreshold}).`,
              sourceEventId: plan.id, dedupKey: `automation-schedule-backlog:${context.tenantId}:${now.toISOString().slice(0, 10)}`,
              eventType: 'AUTOMATION_SCHEDULE_BACKLOG', targetRole: 'TENANT_ADMIN',
              payload: { backlog: totals.backlog, threshold: alertThreshold }, emailState: 'skipped',
            }).onConflictDoNothing();
          }
        }
      }
      return (due.rows as { id: string }[]).map(({ id }) => id);
    });

    // Pass 1: resume slots left CLAIMED by a dead worker (lease expired).
    const resumable = await withTenantTransaction(context, async (tx) => tx.execute(sql`
      SELECT s.id AS "slotId", s.plan_id AS "planId" FROM automation_cadence_slots s
      JOIN automation_cadence_plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
      WHERE s.tenant_id = ${context.tenantId} AND s.status = 'CLAIMED' AND p.status = 'ACTIVE'
        AND (p.claim_token IS NULL OR p.claimed_at <= ${new Date(now.getTime() - leaseMs).toISOString()})
      ORDER BY s.created_at, s.id
    `));
    for (const row of resumable.rows as { slotId: string; planId: string }[]) {
      const outcome = await this.resumeCadenceSlot(context, row.planId, row.slotId, { now, batchLimit, leaseMs });
      if (outcome) {
        totals.resumedSlots++;
        totals.runsCreated += outcome.runsCreated;
        if (outcome.done) totals.slotsCompleted++;
      }
    }

    // Pass 2: claim and process due plans, one plan at a time.
    for (const planId of duePlanIds) {
      const outcome = await this.processCadencePlan(context, planId, { now, batchLimit, leaseMs, graceMs });
      if (!outcome) continue;
      totals.claimedPlans++;
      totals.runsCreated += outcome.runsCreated;
      totals.slotsCompleted += outcome.slotsCompleted;
      totals.slotsSkipped += outcome.slotsSkipped;
    }
    return totals;
  }

  // Atomically claim one due plan (single conditional UPDATE: concurrent
  // workers race on the row and exactly one wins), classify its due slots
  // under the missed-run policy, and execute the surviving slot(s).
  private async processCadencePlan(context: TenantContext, planId: string, options: {
    now: Date; batchLimit: number; leaseMs: number; graceMs: number;
  }) {
    const { now, batchLimit, leaseMs, graceMs } = options;
    const claimToken = randomUUID();
    const claimed = await withTenantTransaction(context, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE automation_cadence_plans
        SET claim_token = ${claimToken}, claimed_at = ${now.toISOString()}, updated_at = clock_timestamp()
        WHERE tenant_id = ${context.tenantId} AND id = ${planId} AND status = 'ACTIVE'
          AND next_due_at <= ${now.toISOString()}
          AND (claim_token IS NULL OR claimed_at <= ${new Date(now.getTime() - leaseMs).toISOString()})
        RETURNING id
      `);
      return result.rows.length > 0;
    });
    if (!claimed) return null;

    const prepared = await withTenantTransaction(context, async (tx) => {
      const [plan] = await tx.select().from(automationCadencePlans).where(and(
        eq(automationCadencePlans.tenantId, context.tenantId), eq(automationCadencePlans.id, planId)));
      if (!plan || plan.status !== 'ACTIVE' || plan.claimToken !== claimToken) return null;
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.id, plan.ruleId)));
      const version = rule?.currentVersion === plan.ruleVersion
        ? await this.readVersion(tx, context, plan.appId, plan.ruleId, plan.ruleVersion).catch(() => null) : null;
      const [grant] = version ? await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, plan.ruleId),
        eq(automationGrants.ruleVersion, plan.ruleVersion), isNull(automationGrants.revokedAt))) : [];
      const cfg = version ? this.configOf(version) : null;
      const schedule = cfg ? this.scheduleConfigOf(cfg) : null;
      const covers = grant && cfg
        ? await this.grantCoversExecution(tx, context.tenantId, plan.appId, cfg, grant) : false;
      if (!rule?.enabled || rule.archivedAt || !version || version.status !== 'published' || !grant || !cfg || !schedule ||
        !covers) {
        if (rule?.enabled && !rule.archivedAt && version?.status === 'published' && cfg && !covers) {
          await this.latchAuthorizationPause(tx, context, plan.appId, plan.ruleId, plan.ruleVersion);
        }
        await this.invalidateCadencePlans(tx, context.tenantId, plan.ruleId,
          !rule?.enabled || rule.archivedAt ? 'rule-disabled' : !grant ? 'grant-revoked' : 'version-superseded',
          { onlyVersion: plan.ruleVersion });
        return null;
      }
      const dueSlots = enumerateSlots(schedule, new Date(new Date(plan.nextDueAt).getTime() - 1000), now)
        .filter((slot) => slot.utc >= new Date(plan.nextDueAt) || slot.slotKey === plan.nextSlotKey);
      const fromKey = dueSlots.findIndex((slot) => slot.slotKey === plan.nextSlotKey);
      const pending = fromKey >= 0 ? dueSlots.slice(fromKey) : dueSlots;
      let slotsSkipped = 0;
      const existent: ScheduleSlot[] = [];
      for (const slot of pending) {
        if (!slot.exists) {
          await tx.insert(automationCadenceSlots).values({
            tenantId: context.tenantId, appId: plan.appId, planId: plan.id, ruleId: plan.ruleId,
            ruleVersion: plan.ruleVersion, slotKey: slot.slotKey, localDate: slot.localDate,
            scheduledFor: slot.utc.toISOString(), status: 'SKIPPED_NONEXISTENT_TIME', completedAt: sql`clock_timestamp()`,
          }).onConflictDoNothing();
          slotsSkipped++;
        } else existent.push(slot);
      }
      const missed = existent.filter((slot) => now.getTime() - slot.utc.getTime() > graceMs);
      const onTime = existent.filter((slot) => now.getTime() - slot.utc.getTime() <= graceMs);
      const policy = schedule.missedRunPolicy ?? 'skip';
      const executions: { slot: ScheduleSlot; isCatchup: boolean }[] = [];
      const catchupSlot = policy === 'catch_up_latest' && missed.length ? missed[missed.length - 1] : null;
      for (const slot of missed) {
        if (catchupSlot && slot.slotKey === catchupSlot.slotKey) {
          executions.push({ slot, isCatchup: true });
          continue;
        }
        await tx.insert(automationCadenceSlots).values({
          tenantId: context.tenantId, appId: plan.appId, planId: plan.id, ruleId: plan.ruleId,
          ruleVersion: plan.ruleVersion, slotKey: slot.slotKey, localDate: slot.localDate,
          scheduledFor: slot.utc.toISOString(), status: 'SKIPPED_MISSED', completedAt: sql`clock_timestamp()`,
        }).onConflictDoNothing();
        slotsSkipped++;
      }
      for (const slot of onTime) executions.push({ slot, isCatchup: false });
      const slotRows: (typeof automationCadenceSlots.$inferSelect)[] = [];
      let inFlight = false;
      for (const { slot, isCatchup } of executions) {
        const [row] = await tx.insert(automationCadenceSlots).values({
          tenantId: context.tenantId, appId: plan.appId, planId: plan.id, ruleId: plan.ruleId,
          ruleVersion: plan.ruleVersion, slotKey: slot.slotKey, localDate: slot.localDate,
          scheduledFor: slot.utc.toISOString(), isCatchup, status: 'CLAIMED', batchId: randomUUID(), claimToken,
        }).onConflictDoNothing().returning();
        if (row) slotRows.push(row);
        else {
          // A slot row already exists for this period: if it is still
          // CLAIMED, a previous batch is in flight (batch limit or a
          // crashed worker) -- the resume path owns it, and this pass
          // must not advance the plan past it.
          const [existing] = await tx.select({ status: automationCadenceSlots.status }).from(automationCadenceSlots)
            .where(and(eq(automationCadenceSlots.tenantId, context.tenantId),
              eq(automationCadenceSlots.ruleId, plan.ruleId),
              eq(automationCadenceSlots.ruleVersion, plan.ruleVersion),
              eq(automationCadenceSlots.slotKey, slot.slotKey)));
          if (existing?.status === 'CLAIMED') inFlight = true;
        }
      }
      if (!slotRows.length && inFlight) {
        await tx.update(automationCadencePlans).set({
          claimToken: null, claimedAt: null, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(automationCadencePlans.tenantId, context.tenantId),
          eq(automationCadencePlans.id, plan.id), eq(automationCadencePlans.claimToken, claimToken)));
      }
      if (!slotRows.length && !inFlight) {
        const next = nextSlotAfter(schedule, now);
        await tx.update(automationCadencePlans).set({
          lastCompletedSlot: pending.length ? pending[pending.length - 1].slotKey : plan.lastCompletedSlot,
          nextDueAt: next.utc.toISOString(), nextSlotKey: next.slotKey, claimToken: null, claimedAt: null,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(automationCadencePlans.tenantId, context.tenantId),
          eq(automationCadencePlans.id, plan.id), eq(automationCadencePlans.claimToken, claimToken)));
      }
      return { plan, cfg, grant, schedule, slotRows, slotsSkipped };
    });
    if (!prepared) return { runsCreated: 0, slotsCompleted: 0, slotsSkipped: 0 };
    let runsCreated = 0, slotsCompleted = 0;
    for (const slotRow of prepared.slotRows) {
      const outcome = await this.executeCadenceSlot(context, prepared.plan, slotRow, prepared.cfg, prepared.grant, batchLimit, now);
      runsCreated += outcome.runsCreated;
      if (outcome.done) slotsCompleted++;
    }
    return { runsCreated, slotsCompleted, slotsSkipped: prepared.slotsSkipped };
  }

  // Re-acquire a CLAIMED slot whose worker died and continue it from its
  // checkpoint. Already-created runs are protected by their idempotency
  // keys, so resumption never duplicates a logical run.
  private async resumeCadenceSlot(context: TenantContext, planId: string, slotId: string, options: {
    now: Date; batchLimit: number; leaseMs: number;
  }) {
    const claimToken = randomUUID();
    const prepared = await withTenantTransaction(context, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE automation_cadence_plans
        SET claim_token = ${claimToken}, claimed_at = ${options.now.toISOString()}, updated_at = clock_timestamp()
        WHERE tenant_id = ${context.tenantId} AND id = ${planId} AND status = 'ACTIVE'
          AND (claim_token IS NULL OR claimed_at <= ${new Date(options.now.getTime() - options.leaseMs).toISOString()})
        RETURNING id
      `);
      if (!result.rows.length) return null;
      const [plan] = await tx.select().from(automationCadencePlans).where(and(
        eq(automationCadencePlans.tenantId, context.tenantId), eq(automationCadencePlans.id, planId)));
      const [slotRow] = await tx.select().from(automationCadenceSlots).where(and(
        eq(automationCadenceSlots.tenantId, context.tenantId), eq(automationCadenceSlots.id, slotId),
        eq(automationCadenceSlots.status, 'CLAIMED')));
      if (!plan || !slotRow) return null;
      await tx.update(automationCadenceSlots).set({ claimToken }).where(and(
        eq(automationCadenceSlots.tenantId, context.tenantId), eq(automationCadenceSlots.id, slotId)));
      const version = await this.readVersion(tx, context, plan.appId, plan.ruleId, plan.ruleVersion).catch(() => null);
      const [grant] = version ? await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, plan.ruleId),
        eq(automationGrants.ruleVersion, plan.ruleVersion), isNull(automationGrants.revokedAt))) : [];
      if (!version || !grant) return null;
      const cfg = this.configOf(version);
      if (!await this.grantCoversExecution(tx, context.tenantId, plan.appId, cfg, grant)) return null;
      return { plan, slotRow: { ...slotRow, claimToken }, cfg, grant };
    });
    if (!prepared) return null;
    return this.executeCadenceSlot(context, prepared.plan, prepared.slotRow, prepared.cfg, prepared.grant, options.batchLimit, options.now);
  }

  // Execute one claimed slot: scan candidate records in stable id order,
  // filter by the rule conditions, and create + execute one run per
  // matching record through the shared action engine. At most batchLimit
  // candidates are examined per call; the slot checkpoint (cursor +
  // processed count) is persisted per record, in the same transaction as
  // that record's run, so a crash loses at most the in-flight record and
  // resumption continues exactly where the checkpoint stopped.
  private async executeCadenceSlot(context: TenantContext, plan: typeof automationCadencePlans.$inferSelect,
    slotRow: typeof automationCadenceSlots.$inferSelect, cfg: AutomationRuleConfig,
    grant: typeof automationGrants.$inferSelect, batchLimit: number, now: Date) {
    let cursor = slotRow.cursorRecordId;
    let processed = slotRow.processedCount;
    let runsCreated = 0;
    const candidates = await withTenantTransaction(context, async (tx) => tx.select().from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, plan.appId), isNull(records.deletedAt),
      cursor ? sql`${records.id} > ${cursor}` : undefined,
    )).orderBy(records.id).limit(batchLimit));
    for (const candidate of candidates) {
      const matches = evaluateGroup(candidate.data, cfg.conditions.eventSnapshot, []) &&
        evaluateGroup(candidate.data, cfg.conditions.currentState, []);
      await withTenantTransaction(context, async (tx) => {
        if (matches) {
          const identity = `${plan.appId}:schedule:${plan.ruleId}:${plan.ruleVersion}:${slotRow.slotKey}:${candidate.id}`;
          const runId = randomUUID();
          const [run] = await tx.insert(automationRuns).values({
            id: runId, tenantId: context.tenantId, appId: plan.appId, ruleId: plan.ruleId,
            ruleVersion: plan.ruleVersion, eventId: null,
            triggerIdentity: `schedule:${slotRow.slotKey}${slotRow.isCatchup ? ':catchup' : ''}`,
            idempotencyKey: identity, recordId: candidate.id, batchId: slotRow.batchId,
            rootCausationId: slotRow.batchId ?? runId, parentRunId: null, causationDepth: 1,
            originRuleId: plan.ruleId, originActionId: null, status: 'RUNNING',
            startedAt: now.toISOString(),
          }).onConflictDoNothing().returning();
          if (run) {
            runsCreated++;
            const actionRows: { action: AutomationRuleConfig['actions'][number];
              row: { actionId: string; idempotencyKey: string } }[] = [];
            for (const [position, action] of cfg.actions.entries()) {
              const [row] = await tx.insert(automationRunActions).values({
                tenantId: context.tenantId, appId: plan.appId, runId: run.id, actionId: action.actionId,
                position, status: 'PENDING', idempotencyKey: `${identity}:${action.actionId}`,
              }).onConflictDoNothing().returning();
              if (row) actionRows.push({ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } });
            }
            await this.executeActions(tx, { tenantId: context.tenantId, userId: grant.approvedBy }, {
              runId: run.id, appId: plan.appId, ruleId: plan.ruleId,
              rootCausationId: run.rootCausationId, causationDepth: run.causationDepth,
              cfg, record: serializeRecord(candidate), eventId: null, actionRows,
              readableFieldIds: grant.readableFieldIds,
            });
          }
        }
        processed++;
        cursor = candidate.id;
        await tx.update(automationCadenceSlots).set({
          cursorRecordId: candidate.id, processedCount: processed,
        }).where(and(eq(automationCadenceSlots.tenantId, context.tenantId),
          eq(automationCadenceSlots.id, slotRow.id), eq(automationCadenceSlots.status, 'CLAIMED')));
      });
    }
    let done = candidates.length < batchLimit;
    if (!done) {
      const remaining = await withTenantTransaction(context, async (tx) => tx.select({ id: records.id }).from(records)
        .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, plan.appId),
          isNull(records.deletedAt), sql`${records.id} > ${cursor}`)).limit(1));
      done = remaining.length === 0;
    }
    if (done) {
      const schedule = this.scheduleConfigOf(cfg);
      await withTenantTransaction(context, async (tx) => {
        await tx.update(automationCadenceSlots).set({
          status: 'COMPLETED', completedAt: sql`clock_timestamp()`,
        }).where(and(eq(automationCadenceSlots.tenantId, context.tenantId),
          eq(automationCadenceSlots.id, slotRow.id), eq(automationCadenceSlots.status, 'CLAIMED')));
        if (schedule) {
          const next = nextSlotAfter(schedule, new Date(slotRow.scheduledFor));
          await tx.update(automationCadencePlans).set({
            lastCompletedSlot: slotRow.slotKey, nextDueAt: next.utc.toISOString(), nextSlotKey: next.slotKey,
            claimToken: null, claimedAt: null, updatedAt: sql`clock_timestamp()`,
          }).where(and(eq(automationCadencePlans.tenantId, context.tenantId),
            eq(automationCadencePlans.id, plan.id), eq(automationCadencePlans.status, 'ACTIVE'),
            sql`(${automationCadencePlans.claimToken} = ${slotRow.claimToken} OR ${automationCadencePlans.claimToken} IS NULL OR ${automationCadencePlans.nextSlotKey} = ${slotRow.slotKey})`));
        }
      });
    }
    return { runsCreated, done };
  }

  // ---------------------------------------------------------------------
  // J5-3 polling differential detection (connector.fileChanged trigger):
  // the worker polls each published file-watch rule's OneDrive folder
  // through the provider delta feed. Detection state lives in
  // connector_file_watches (cursor, backoff) and connector_file_events
  // (per-item dedup ledger). A detected change materializes ONE record
  // in the rule's own app from the configured file mappings, then runs
  // the rule's actions on it through the shared engine. The first poll
  // of a watch only establishes the baseline and fires nothing.
  // ---------------------------------------------------------------------

  /** One detection pass for a tenant: ensure watch rows for published
   * file-watch rules, then poll every due ACTIVE watch. */
  async processConnectorFileWatches(context: TenantContext, options: { now?: Date } = {}) {
    const now = options.now ?? new Date();
    await withTenantTransaction(context, async (tx) => { await this.ensureConnectorFileWatches(tx, context); });
    const due = await withTenantTransaction(context, async (tx) => tx.select().from(connectorFileWatches)
      .where(and(eq(connectorFileWatches.tenantId, context.tenantId),
        eq(connectorFileWatches.status, 'ACTIVE'),
        // Due under the caller's clock, or already due under the
        // database clock (a watch created by this very pass stamps its
        // first next_poll_at with clock_timestamp(), which is always a
        // few milliseconds after the caller's `now` was captured; it
        // must still be polled in this pass, not the next one).
        sql`(${connectorFileWatches.nextPollAt} <= ${now.toISOString()}::timestamptz
          OR ${connectorFileWatches.nextPollAt} <= clock_timestamp())`))
      .orderBy(connectorFileWatches.nextPollAt).limit(AUTOMATION_CONNECTOR_WATCH_BATCH));
    let fired = 0;
    for (const watch of due) {
      fired += await this.pollConnectorFileWatch(context, watch, now);
    }
    return { watches: due.length, fired };
  }

  private async ensureConnectorFileWatches(tx: TenantTransaction, context: TenantContext) {
    const candidates = await tx.select({ rule: automationRules, version: automationRuleVersions })
      .from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).innerJoin(automationGrants, and(
        eq(automationGrants.tenantId, automationRules.tenantId),
        eq(automationGrants.ruleId, automationRules.id),
        eq(automationGrants.ruleVersion, automationRuleVersions.version),
        isNull(automationGrants.revokedAt),
      )).where(and(eq(automationRules.tenantId, context.tenantId),
        eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
        isNull(automationRules.authPausedAt),
        eq(automationRuleVersions.status, 'published'),
        sql`${automationRuleVersions.trigger}->>'eventType' = 'connector.fileChanged'`));
    for (const { rule, version } of candidates) {
      const cfg = this.configOf(version);
      const watchCfg = cfg.trigger.connectorFileWatch;
      if (!watchCfg) continue;
      const configHash = createHash('sha256').update(JSON.stringify(watchCfg)).digest('hex');
      const [existing] = await tx.select().from(connectorFileWatches).where(and(
        eq(connectorFileWatches.tenantId, context.tenantId),
        eq(connectorFileWatches.ruleId, rule.id),
        eq(connectorFileWatches.ruleVersion, version.version)));
      if (!existing) {
        await tx.insert(connectorFileWatches).values({
          tenantId: context.tenantId, appId: rule.appId, ruleId: rule.id, ruleVersion: version.version,
          connectionId: watchCfg.connectionId, folderItemId: watchCfg.folderItemId ?? 'root',
          driveId: watchCfg.driveId ?? null, configHash,
        }).onConflictDoNothing();
      } else if (existing.configHash !== configHash || existing.connectionId !== watchCfg.connectionId) {
        // The watch configuration changed: restart detection from a
        // fresh baseline under the new configuration.
        await tx.update(connectorFileWatches).set({
          connectionId: watchCfg.connectionId, folderItemId: watchCfg.folderItemId ?? 'root',
          driveId: watchCfg.driveId ?? null, configHash,
          deltaCursor: null, consecutiveFailures: 0, status: 'ACTIVE', lastError: null,
          nextPollAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorFileWatches.tenantId, context.tenantId),
          eq(connectorFileWatches.id, existing.id)));
      } else if (existing.status === 'PAUSED') {
        // A fresh grant exists again (the candidates join requires one)
        // and the rule is no longer authorization-paused: resume.
        await tx.update(connectorFileWatches).set({
          status: 'ACTIVE', nextPollAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorFileWatches.tenantId, context.tenantId),
          eq(connectorFileWatches.id, existing.id)));
      }
    }
  }

  private async pollConnectorFileWatch(context: TenantContext,
    watch: typeof connectorFileWatches.$inferSelect, now: Date): Promise<number> {
    const intervalSeconds = connectorPollIntervalSeconds();
    const prepared = await withTenantTransaction(context, async (tx) => {
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.id, watch.ruleId)));
      const version = rule?.currentVersion === watch.ruleVersion
        ? await this.readVersion(tx, context, watch.appId, watch.ruleId, watch.ruleVersion).catch(() => null) : null;
      const cfg = version ? this.configOf(version) : null;
      const pauseWatch = async (latch: boolean) => {
        if (latch) await this.latchAuthorizationPause(tx, context, watch.appId, watch.ruleId, watch.ruleVersion);
        await tx.update(connectorFileWatches).set({ status: 'PAUSED', updatedAt: sql`clock_timestamp()` })
          .where(and(eq(connectorFileWatches.tenantId, context.tenantId),
            eq(connectorFileWatches.id, watch.id)));
      };
      if (!rule?.enabled || rule.archivedAt || !version || version.status !== 'published' ||
        !cfg?.trigger.connectorFileWatch) {
        await pauseWatch(false);
        return null;
      }
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, watch.ruleId),
        eq(automationGrants.ruleVersion, watch.ruleVersion), isNull(automationGrants.revokedAt)));
      if (!grant || !await this.grantCoversExecution(tx, context.tenantId, watch.appId, cfg, grant)) {
        await pauseWatch(true);
        return null;
      }
      return { cfg, grant };
    });
    if (!prepared) return 0;
    const { cfg, grant } = prepared;
    const watchCfg = cfg.trigger.connectorFileWatch!;
    const kinds = new Set<string>(watchCfg.kinds ?? ['added', 'changed']);
    try {
      const deps = resolveConnectorDeps(this.connectorDeps);
      const env = connectorEnvironment();
      const { accessToken } = await acquireConnectorAccessToken(this.connectorDeps, context, watch.connectionId);
      const { items, deltaLink } = await graphDriveDelta(deps, env, accessToken,
        watch.folderItemId, watch.deltaCursor, watch.driveId ?? undefined);
      const baseline = watch.deltaCursor === null;
      // J53-F2: dedup the WHOLE window against the event ledger
      // before the per-pass cap is spent. Entries already ledgered
      // (fired or baselined by an earlier pass) are skipped without
      // consuming budget; the cap applies to new entries only. The
      // window counts as drained only when every entry was skipped
      // or processed -- otherwise the cursor stays put and the next
      // pass re-presents the window, where the now-ledgered head is
      // skipped cheaply and the remainder is processed.
      const etagOf = (item: DriveItem) => item.eTag ?? item.cTag
        ?? `${item.id}:${item.lastModifiedDateTime ?? ''}:${item.size ?? ''}`;
      const ledgered = await withTenantTransaction(context, async (tx) => {
        const ids = [...new Set(items.filter((item) => !item.folder && !item.deleted)
          .map((item) => item.id))];
        if (!ids.length) return new Set<string>();
        const rows = await tx.select({
          itemId: connectorFileEvents.itemId, etag: connectorFileEvents.etag,
        }).from(connectorFileEvents).where(and(
          eq(connectorFileEvents.tenantId, context.tenantId),
          eq(connectorFileEvents.watchId, watch.id),
          inArray(connectorFileEvents.itemId, ids)));
        return new Set(rows.map((row) => `${row.itemId}\n${row.etag}`));
      });
      let fired = 0;
      let processedNew = 0;
      let drained = true;
      for (const item of items) {
        if (item.folder || item.deleted) continue;
        const etag = etagOf(item);
        if (ledgered.has(`${item.id}\n${etag}`)) continue;
        if (processedNew >= AUTOMATION_CONNECTOR_DELTA_ITEM_LIMIT) {
          drained = false;
          break;
        }
        processedNew += 1;
        const didFire = await withTenantTransaction(context, async (tx) => {
          const [prior] = await tx.select({ id: connectorFileEvents.id }).from(connectorFileEvents)
            .where(and(eq(connectorFileEvents.tenantId, context.tenantId),
              eq(connectorFileEvents.watchId, watch.id),
              eq(connectorFileEvents.itemId, item.id))).limit(1);
          const kind = baseline ? 'baseline' as const : prior ? 'changed' as const : 'added' as const;
          const [event] = await tx.insert(connectorFileEvents).values({
            tenantId: context.tenantId, watchId: watch.id, itemId: item.id, etag,
            changeKind: kind, fired: false, itemName: item.name,
          }).onConflictDoNothing().returning();
          if (!event) return false; // this exact (item, etag) is already ledgered
          if (baseline || !kinds.has(kind)) return false;
          return this.materializeConnectorFileChange(tx, context, watch, cfg, grant, item,
            kind as 'added' | 'changed', etag, now, { deps, env, accessToken }, event.id);
        });
        if (didFire) fired++;
      }
      await withTenantTransaction(context, async (tx) => {
        await tx.update(connectorFileWatches).set({
          ...(drained ? { deltaCursor: deltaLink } : {}),
          lastPolledAt: now, consecutiveFailures: 0, lastError: null,
          nextPollAt: new Date(now.getTime() + intervalSeconds * 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorFileWatches.tenantId, context.tenantId),
          eq(connectorFileWatches.id, watch.id)));
      });
      return fired;
    } catch (error) {
      // Poll failure: the cursor does NOT advance, the failure count
      // drives exponential backoff (interval x2^n, capped at x16), and
      // the next successful pass resumes exactly where this one stopped
      // -- the event ledger makes re-presentation duplicate-safe.
      const failure = asConnectorFailure(error);
      const message = (failure?.message ?? (error instanceof Error ? error.message : String(error))).slice(0, 1000);
      const failures = watch.consecutiveFailures + 1;
      const backoffSeconds = intervalSeconds * 2 ** Math.min(failures, 4);
      await withTenantTransaction(context, async (tx) => {
        await tx.update(connectorFileWatches).set({
          consecutiveFailures: failures, lastError: message,
          nextPollAt: new Date(now.getTime() + backoffSeconds * 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorFileWatches.tenantId, context.tenantId),
          eq(connectorFileWatches.id, watch.id)));
      }).catch(() => undefined);
      return 0;
    }
  }

  private async materializeConnectorFileChange(tx: TenantTransaction, context: TenantContext,
    watch: typeof connectorFileWatches.$inferSelect, cfg: AutomationRuleConfig,
    grant: typeof automationGrants.$inferSelect, item: DriveItem,
    kind: 'added' | 'changed', etag: string, now: Date,
    provider: { deps: Required<ConnectorDeps>; env: ReturnType<typeof connectorEnvironment>; accessToken: string },
    eventRowId: string): Promise<boolean> {
    const watchCfg = cfg.trigger.connectorFileWatch!;
    const delegated = { tenantId: context.tenantId, userId: grant.approvedBy };
    const target = await this.schema.writable(tx, delegated, watch.appId, 'create');
    const byId = new Map(target.fields.map((field) => [field.fieldId, field]));
    const data: RecordData = {};
    const prevalidatedFileIds = new Set<string>();
    for (const mapping of watchCfg.fileMappings) {
      const field = byId.get(mapping.targetFieldId);
      if (!field) {
        throw codedError('CONNECTOR_FILE_TARGET_FIELD_NOT_FOUND',
          'File mapping target field is not in the application schema: ' + mapping.targetFieldId);
      }
      if (mapping.mode === 'constant') {
        const rawConstant = typeof mapping.value === 'string' ? mapping.value
          : typeof mapping.value === 'object' ? JSON.stringify(mapping.value) : String(mapping.value);
        const normalized = normalizeValue(field.type, rawConstant, field.options);
        if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + mapping.targetFieldId);
        data[mapping.targetFieldId] = normalized;
        continue;
      }
      const key = mapping.sourceFieldId!;
      if (key === 'file') {
        if (field.type !== 'attachment') {
          throw codedError('CONNECTOR_FILE_TARGET_NOT_ATTACHMENT',
            'The file source key requires an attachment target field: ' + mapping.targetFieldId);
        }
        const { bytes, contentType } = await graphDownloadDriveItem(provider.deps, provider.env,
          provider.accessToken, item.id, watch.driveId ?? undefined);
        const fileId = randomUUID();
        const stored = await localAttachmentStorage()
          .put(attachmentKey(context.tenantId, watch.appId, fileId), bytes);
        await tx.insert(files).values({
          tenantId: context.tenantId, appId: watch.appId, id: fileId, uploadedBy: grant.approvedBy,
          name: item.name, contentType: item.mimeType ?? contentType ?? 'application/octet-stream',
          bytes: stored.bytes, sha256: stored.sha256, state: 'READY',
        });
        data[mapping.targetFieldId] = JSON.stringify([fileId]);
        prevalidatedFileIds.add(fileId);
        continue;
      }
      const raw = key === 'filename' ? item.name
        : key === 'fileid' ? item.id
          : key === 'fileurl' ? (item.webUrl ?? '')
            : key === 'filesize' ? String(item.size ?? '')
              : key === 'filemodified' ? (item.lastModifiedDateTime ?? '')
                : kind;
      const normalized = normalizeValue(field.type, raw, field.options);
      if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + mapping.targetFieldId);
      data[mapping.targetFieldId] = normalized;
    }
    const runId = randomUUID();
    const batchId = randomUUID();
    const identity = `${watch.appId}:connector-file:${watch.ruleId}:${watch.ruleVersion}:${watch.id}:${item.id}:${etag}`;
    // origin_action_id is a uuid column: the watch origin is a stable
    // synthetic action id derived from the watch id (the origin rule
    // itself is carried by originRuleId).
    const originDigest = createHash('sha256').update(`connector-file-watch:${watch.id}`).digest();
    originDigest[6] = (originDigest[6] & 0x0f) | 0x50;
    originDigest[8] = (originDigest[8] & 0x3f) | 0x80;
    const originActionId = [
      originDigest.subarray(0, 4).toString('hex'), originDigest.subarray(4, 6).toString('hex'),
      originDigest.subarray(6, 8).toString('hex'), originDigest.subarray(8, 10).toString('hex'),
      originDigest.subarray(10, 16).toString('hex'),
    ].join('-');
    const causation = {
      rootCausationId: batchId, parentRunId: runId, causationDepth: 1,
      originRuleId: watch.ruleId, originActionId,
    };
    // Replay guard: a committed run under this identity means the
    // change was already materialized (the event ledger normally
    // catches this first; this is the second line).
    const [priorRun] = await tx.select({ id: automationRuns.id }).from(automationRuns)
      .where(and(eq(automationRuns.tenantId, context.tenantId),
        eq(automationRuns.idempotencyKey, identity))).limit(1);
    if (priorRun) {
      await tx.update(connectorFileEvents).set({ runId: priorRun.id, fired: true })
        .where(and(eq(connectorFileEvents.tenantId, context.tenantId),
          eq(connectorFileEvents.id, eventRowId)));
      return true;
    }
    // The record is created WITHOUT automation causation: the outbox
    // parent-run FK requires the run to exist before any event may
    // reference it, and the run in turn requires the record. The
    // created event is therefore a plain record.created (other rules
    // may legitimately react to it); the watch run below carries the
    // provenance, and its actions write with the run as their parent.
    void causation;
    const created = await this.recordWrites.persistCreate(tx, delegated, watch.appId, data, target, 'api',
      identity, undefined, undefined, prevalidatedFileIds);
    const [run] = await tx.insert(automationRuns).values({
      id: runId, tenantId: context.tenantId, appId: watch.appId, ruleId: watch.ruleId,
      ruleVersion: watch.ruleVersion, eventId: null,
      triggerIdentity: `connector-file:${kind}:${item.id}`, idempotencyKey: identity,
      recordId: created.id, batchId, rootCausationId: batchId, parentRunId: null,
      causationDepth: 1, originRuleId: watch.ruleId, originActionId: null,
      status: 'RUNNING', startedAt: now.toISOString(),
    }).onConflictDoNothing().returning();
    if (!run) return false; // defensive: the event ledger already claimed this change
    await tx.update(connectorFileEvents).set({ runId: run.id, fired: true })
      .where(and(eq(connectorFileEvents.tenantId, context.tenantId),
        eq(connectorFileEvents.id, eventRowId)));
    const actionRows: { action: AutomationRuleConfig['actions'][number];
      row: { actionId: string; idempotencyKey: string } }[] = [];
    for (const [position, action] of cfg.actions.entries()) {
      const [row] = await tx.insert(automationRunActions).values({
        tenantId: context.tenantId, appId: watch.appId, runId: run.id, actionId: action.actionId,
        position, status: 'PENDING', idempotencyKey: `${identity}:${action.actionId}`,
      }).onConflictDoNothing().returning();
      if (row) actionRows.push({ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } });
    }
    const matches = evaluateGroup(created.data, cfg.conditions.eventSnapshot, []) &&
      evaluateGroup(created.data, cfg.conditions.currentState, []);
    if (!matches) {
      await tx.update(automationRuns).set({
        status: 'SKIPPED_CONDITION', completedAt: sql`clock_timestamp()`,
      }).where(and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, run.id)));
      return true;
    }
    await this.executeActions(tx, delegated, {
      runId: run.id, appId: watch.appId, ruleId: watch.ruleId,
      rootCausationId: batchId, causationDepth: 1, cfg, record: created, eventId: null,
      actionRows, readableFieldIds: grant.readableFieldIds,
    });
    return true;
  }

  // ---------------------------------------------------------------------
  // J5-5 polling new-row detection (connector.excelRowAdded): the
  // Excel counterpart of the file watch above. The worker polls each
  // published row-watch rule's workbook table; a row's identity is
  // the value of the configured key column (canonical string form,
  // trimmed). Detection state lives in connector_excel_watches
  // (baseline flag, backoff) and connector_excel_row_events (the
  // per-key ledger -- there is no provider cursor; the ledger IS the
  // detection state). The first poll only snapshots the existing
  // keys as the baseline and fires nothing; a later poll fires
  // exactly once per NEW key, materializing one record in the rule's
  // own app from the row mappings and running the rule's actions on
  // it through the shared engine.
  // ---------------------------------------------------------------------

  /** One detection pass for a tenant: ensure watch rows for published
   * Excel row-watch rules, then poll every due ACTIVE watch. */
  async processConnectorExcelWatches(context: TenantContext, options: { now?: Date } = {}) {
    const now = options.now ?? new Date();
    await withTenantTransaction(context, async (tx) => { await this.ensureConnectorExcelWatches(tx, context); });
    const due = await withTenantTransaction(context, async (tx) => tx.select().from(connectorExcelWatches)
      .where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
        eq(connectorExcelWatches.status, 'ACTIVE'),
        sql`(${connectorExcelWatches.nextPollAt} <= ${now.toISOString()}::timestamptz
          OR ${connectorExcelWatches.nextPollAt} <= clock_timestamp())`))
      .orderBy(connectorExcelWatches.nextPollAt).limit(AUTOMATION_CONNECTOR_WATCH_BATCH));
    let fired = 0;
    for (const watch of due) {
      fired += await this.pollConnectorExcelWatch(context, watch, now);
    }
    return { watches: due.length, fired };
  }

  private async ensureConnectorExcelWatches(tx: TenantTransaction, context: TenantContext) {
    const candidates = await tx.select({ rule: automationRules, version: automationRuleVersions })
      .from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).innerJoin(automationGrants, and(
        eq(automationGrants.tenantId, automationRules.tenantId),
        eq(automationGrants.ruleId, automationRules.id),
        eq(automationGrants.ruleVersion, automationRuleVersions.version),
        isNull(automationGrants.revokedAt),
      )).where(and(eq(automationRules.tenantId, context.tenantId),
        eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
        isNull(automationRules.authPausedAt),
        eq(automationRuleVersions.status, 'published'),
        sql`${automationRuleVersions.trigger}->>'eventType' = 'connector.excelRowAdded'`));
    for (const { rule, version } of candidates) {
      const cfg = this.configOf(version);
      const watchCfg = cfg.trigger.connectorExcelWatch;
      if (!watchCfg) continue;
      const configHash = createHash('sha256').update(JSON.stringify(watchCfg)).digest('hex');
      const [existing] = await tx.select().from(connectorExcelWatches).where(and(
        eq(connectorExcelWatches.tenantId, context.tenantId),
        eq(connectorExcelWatches.ruleId, rule.id),
        eq(connectorExcelWatches.ruleVersion, version.version)));
      if (!existing) {
        await tx.insert(connectorExcelWatches).values({
          tenantId: context.tenantId, appId: rule.appId, ruleId: rule.id, ruleVersion: version.version,
          connectionId: watchCfg.connectionId, itemId: watchCfg.itemId ?? null,
          itemPath: watchCfg.itemPath ?? null, tableName: watchCfg.tableName,
          keyColumn: watchCfg.keyColumn, configHash,
        }).onConflictDoNothing();
      } else if (existing.configHash !== configHash || existing.connectionId !== watchCfg.connectionId) {
        // The watch configuration changed: the ledger belongs to the
        // old configuration's key space, so detection restarts from a
        // fresh baseline under the new configuration.
        await tx.delete(connectorExcelRowEvents).where(and(
          eq(connectorExcelRowEvents.tenantId, context.tenantId),
          eq(connectorExcelRowEvents.watchId, existing.id)));
        await tx.update(connectorExcelWatches).set({
          connectionId: watchCfg.connectionId, itemId: watchCfg.itemId ?? null,
          itemPath: watchCfg.itemPath ?? null, tableName: watchCfg.tableName,
          keyColumn: watchCfg.keyColumn, configHash, baselineDone: false,
          consecutiveFailures: 0, status: 'ACTIVE', lastError: null,
          nextPollAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
          eq(connectorExcelWatches.id, existing.id)));
      } else if (existing.status === 'PAUSED') {
        await tx.update(connectorExcelWatches).set({
          status: 'ACTIVE', nextPollAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
          eq(connectorExcelWatches.id, existing.id)));
      }
    }
  }

  private async pollConnectorExcelWatch(context: TenantContext,
    watch: typeof connectorExcelWatches.$inferSelect, now: Date): Promise<number> {
    const intervalSeconds = connectorPollIntervalSeconds();
    const prepared = await withTenantTransaction(context, async (tx) => {
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.id, watch.ruleId)));
      const version = rule?.currentVersion === watch.ruleVersion
        ? await this.readVersion(tx, context, watch.appId, watch.ruleId, watch.ruleVersion).catch(() => null) : null;
      const cfg = version ? this.configOf(version) : null;
      const pauseWatch = async (latch: boolean) => {
        if (latch) await this.latchAuthorizationPause(tx, context, watch.appId, watch.ruleId, watch.ruleVersion);
        await tx.update(connectorExcelWatches).set({ status: 'PAUSED', updatedAt: sql`clock_timestamp()` })
          .where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
            eq(connectorExcelWatches.id, watch.id)));
      };
      if (!rule?.enabled || rule.archivedAt || !version || version.status !== 'published' ||
        !cfg?.trigger.connectorExcelWatch) {
        await pauseWatch(false);
        return null;
      }
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, watch.ruleId),
        eq(automationGrants.ruleVersion, watch.ruleVersion), isNull(automationGrants.revokedAt)));
      if (!grant || !await this.grantCoversExecution(tx, context.tenantId, watch.appId, cfg, grant)) {
        await pauseWatch(true);
        return null;
      }
      return { cfg, grant };
    });
    if (!prepared) return 0;
    const { cfg, grant } = prepared;
    const watchCfg = cfg.trigger.connectorExcelWatch!;
    try {
      const deps = resolveConnectorDeps(this.connectorDeps);
      const env = connectorEnvironment();
      const { accessToken } = await acquireConnectorAccessToken(this.connectorDeps, context, watch.connectionId);
      const workbook = watch.itemId
        ? await graphGetDriveItem(deps, env, accessToken, watch.itemId)
        : await graphResolveDriveItemByPath(deps, env, accessToken, watch.itemPath ?? '');
      if (workbook.folder || workbook.deleted) {
        throw new ConnectorFailure('configuration', 'Excel watch target is not a workbook file');
      }
      const table = await graphGetWorkbookTable(deps, env, accessToken, workbook.id, watch.tableName);
      const keyIndex = table.headers.findIndex((header) => header.trim() === watch.keyColumn.trim());
      if (keyIndex < 0) {
        throw new ConnectorFailure('configuration',
          `Excel table "${watch.tableName}" has no "${watch.keyColumn}" column`,
          'CONNECTOR_EXCEL_KEY_COLUMN_NOT_FOUND');
      }
      // Row identities in table order; a row whose key cell is empty
      // has no identity and is invisible to detection by design.
      const identities: { key: string; rowNumber: number; row: string[] }[] = [];
      for (const [index, row] of table.rows.entries()) {
        const key = excelCellKey(row[keyIndex]);
        if (key) identities.push({ key, rowNumber: index + 1, row });
      }
      if (!watch.baselineDone) {
        // Baseline first: snapshot every current key, fire nothing.
        await withTenantTransaction(context, async (tx) => {
          for (const { key } of identities) {
            await tx.insert(connectorExcelRowEvents).values({
              tenantId: context.tenantId, watchId: watch.id, rowKey: `k:${key}`,
              changeKind: 'baseline', fired: false,
            }).onConflictDoNothing();
          }
          await tx.update(connectorExcelWatches).set({
            baselineDone: true, lastPolledAt: now, consecutiveFailures: 0, lastError: null,
            nextPollAt: new Date(now.getTime() + intervalSeconds * 1000),
            updatedAt: sql`clock_timestamp()`,
          }).where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
            eq(connectorExcelWatches.id, watch.id)));
        });
        return 0;
      }
      const ledgered = await withTenantTransaction(context, async (tx) => {
        const rows = await tx.select({ rowKey: connectorExcelRowEvents.rowKey })
          .from(connectorExcelRowEvents).where(and(
            eq(connectorExcelRowEvents.tenantId, context.tenantId),
            eq(connectorExcelRowEvents.watchId, watch.id)));
        return new Set(rows.map((row) => row.rowKey));
      });
      let fired = 0;
      let processedNew = 0;
      const seenThisPass = new Set<string>();
      for (const identity of identities) {
        const ledgerKey = `k:${identity.key}`;
        // A key identifies a row: a second row carrying an already
        // known key in the same table is not a new row.
        if (ledgered.has(ledgerKey) || seenThisPass.has(ledgerKey)) continue;
        seenThisPass.add(ledgerKey);
        if (processedNew >= AUTOMATION_CONNECTOR_DELTA_ITEM_LIMIT) break;
        processedNew += 1;
        const didFire = await withTenantTransaction(context, async (tx) => {
          const [event] = await tx.insert(connectorExcelRowEvents).values({
            tenantId: context.tenantId, watchId: watch.id, rowKey: ledgerKey,
            changeKind: 'added', fired: false,
          }).onConflictDoNothing().returning();
          if (!event) return false; // a racing pass ledgered this key first
          const headerIndex = new Map(table.headers.map((header, index) => [header.trim(), index]));
          const cells = new Map<string, string>();
          for (const [name, index] of headerIndex) cells.set(name, identity.row[index] ?? '');
          return this.materializeConnectorExcelRow(tx, context, watch, cfg, grant,
            { key: identity.key, rowNumber: identity.rowNumber, cells, itemId: workbook.id },
            now, event.id);
        });
        if (didFire) fired++;
      }
      await withTenantTransaction(context, async (tx) => {
        await tx.update(connectorExcelWatches).set({
          lastPolledAt: now, consecutiveFailures: 0, lastError: null,
          nextPollAt: new Date(now.getTime() + intervalSeconds * 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
          eq(connectorExcelWatches.id, watch.id)));
      });
      return fired;
    } catch (error) {
      // Poll failure: nothing was ledgered by the failed step itself
      // (each fired row commits in its own transaction), the failure
      // count drives exponential backoff (interval x2^n, capped at
      // x16), and the next successful pass resumes from the ledger --
      // re-presentation is duplicate-safe.
      const failure = asConnectorFailure(error);
      const message = (failure?.message ?? (error instanceof Error ? error.message : String(error))).slice(0, 1000);
      const failures = watch.consecutiveFailures + 1;
      const backoffSeconds = intervalSeconds * 2 ** Math.min(failures, 4);
      await withTenantTransaction(context, async (tx) => {
        await tx.update(connectorExcelWatches).set({
          consecutiveFailures: failures, lastError: message,
          nextPollAt: new Date(now.getTime() + backoffSeconds * 1000),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(connectorExcelWatches.tenantId, context.tenantId),
          eq(connectorExcelWatches.id, watch.id)));
      }).catch(() => undefined);
      return 0;
    }
  }

  private async materializeConnectorExcelRow(tx: TenantTransaction, context: TenantContext,
    watch: typeof connectorExcelWatches.$inferSelect, cfg: AutomationRuleConfig,
    grant: typeof automationGrants.$inferSelect,
    detected: { key: string; rowNumber: number; cells: Map<string, string>; itemId: string },
    now: Date, eventRowId: string): Promise<boolean> {
    const watchCfg = cfg.trigger.connectorExcelWatch!;
    const delegated = { tenantId: context.tenantId, userId: grant.approvedBy };
    const target = await this.schema.writable(tx, delegated, watch.appId, 'create');
    const byId = new Map(target.fields.map((field) => [field.fieldId, field]));
    const data: RecordData = {};
    for (const mapping of watchCfg.rowMappings) {
      const field = byId.get(mapping.targetFieldId);
      if (!field) {
        throw codedError('CONNECTOR_EXCEL_TARGET_FIELD_NOT_FOUND',
          'Row mapping target field is not in the application schema: ' + mapping.targetFieldId);
      }
      if (mapping.mode === 'constant') {
        const rawConstant = typeof mapping.value === 'string' ? mapping.value
          : typeof mapping.value === 'object' ? JSON.stringify(mapping.value) : String(mapping.value);
        const normalized = normalizeValue(field.type, rawConstant, field.options);
        if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + mapping.targetFieldId);
        data[mapping.targetFieldId] = normalized;
        continue;
      }
      const source = mapping.sourceFieldId!;
      const raw = source === 'rowkey' ? detected.key
        : source === 'rownumber' ? String(detected.rowNumber)
          : (detected.cells.get(source.trim()) ?? '');
      const normalized = normalizeValue(field.type, raw, field.options);
      if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + mapping.targetFieldId);
      data[mapping.targetFieldId] = normalized;
    }
    const runId = randomUUID();
    const batchId = randomUUID();
    // The run identity binds the row KEY (hashed: keys are free-form
    // cell text), so the same detected row can never materialize
    // twice even if the ledger row were lost.
    const keyDigest = createHash('sha256').update(detected.key).digest('hex');
    const identity = `${watch.appId}:connector-excel:${watch.ruleId}:${watch.ruleVersion}:${watch.id}:${keyDigest}`;
    const [priorRun] = await tx.select({ id: automationRuns.id }).from(automationRuns)
      .where(and(eq(automationRuns.tenantId, context.tenantId),
        eq(automationRuns.idempotencyKey, identity))).limit(1);
    if (priorRun) {
      await tx.update(connectorExcelRowEvents).set({ runId: priorRun.id, fired: true })
        .where(and(eq(connectorExcelRowEvents.tenantId, context.tenantId),
          eq(connectorExcelRowEvents.id, eventRowId)));
      return true;
    }
    // The record is created WITHOUT automation causation, exactly as
    // in the file watch: the watch run below carries the provenance.
    const created = await this.recordWrites.persistCreate(tx, delegated, watch.appId, data, target, 'api',
      identity, undefined, undefined, undefined);
    const [run] = await tx.insert(automationRuns).values({
      id: runId, tenantId: context.tenantId, appId: watch.appId, ruleId: watch.ruleId,
      ruleVersion: watch.ruleVersion, eventId: null,
      triggerIdentity: `connector-excel:added:${detected.itemId}`, idempotencyKey: identity,
      recordId: created.id, batchId, rootCausationId: batchId, parentRunId: null,
      causationDepth: 1, originRuleId: watch.ruleId, originActionId: null,
      status: 'RUNNING', startedAt: now.toISOString(),
    }).onConflictDoNothing().returning();
    if (!run) return false; // defensive: the event ledger already claimed this row
    await tx.update(connectorExcelRowEvents).set({ runId: run.id, fired: true })
      .where(and(eq(connectorExcelRowEvents.tenantId, context.tenantId),
        eq(connectorExcelRowEvents.id, eventRowId)));
    const actionRows: { action: AutomationRuleConfig['actions'][number];
      row: { actionId: string; idempotencyKey: string } }[] = [];
    for (const [position, action] of cfg.actions.entries()) {
      const [row] = await tx.insert(automationRunActions).values({
        tenantId: context.tenantId, appId: watch.appId, runId: run.id, actionId: action.actionId,
        position, status: 'PENDING', idempotencyKey: `${identity}:${action.actionId}`,
      }).onConflictDoNothing().returning();
      if (row) actionRows.push({ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } });
    }
    const matches = evaluateGroup(created.data, cfg.conditions.eventSnapshot, []) &&
      evaluateGroup(created.data, cfg.conditions.currentState, []);
    if (!matches) {
      await tx.update(automationRuns).set({
        status: 'SKIPPED_CONDITION', completedAt: sql`clock_timestamp()`,
      }).where(and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, run.id)));
      return true;
    }
    await this.executeActions(tx, delegated, {
      runId: run.id, appId: watch.appId, ruleId: watch.ruleId,
      rootCausationId: batchId, causationDepth: 1, cfg, record: created, eventId: null,
      actionRows, readableFieldIds: grant.readableFieldIds,
    });
    return true;
  }

  // ---------------------------------------------------------------------
  // P3-C date-relative (T-3 lower half): per-record persistent plans in
  // automation_schedules, maintained by record lifecycle events and by a
  // checkpointed backfill, consumed by the same worker loop and the same
  // executeActions engine as every other trigger. Brief 3.2 contract:
  // date change invalidates + regenerates, delete / disable / revoke /
  // version change invalidate, execution revalidates the live record,
  // 24 actual hours of lateness execute as LATE, beyond that MISSED.
  // ---------------------------------------------------------------------

  private dateRelativeConfigOf(cfg: AutomationRuleConfig): DateRelativeConfig | null {
    if (cfg.trigger.eventType !== 'schedule.dateRelative' || !cfg.trigger.dateRelative) return null;
    const relative = cfg.trigger.dateRelative;
    return {
      source: relative.source, fieldId: relative.fieldId, offsetDays: relative.offsetDays,
      localTime: relative.localTime, timezone: relative.timezone,
    };
  }

  private sourceDateForRecord(relative: DateRelativeConfig,
    record: { data: Record<string, unknown>; createdAt: Date | string }): string | null {
    if (relative.source === 'createdAt') return isoDateInZone(new Date(record.createdAt), relative.timezone);
    const raw = relative.fieldId ? record.data[relative.fieldId] : undefined;
    return isIsoDate(raw) ? raw : null;
  }

  // Regenerate (or invalidate) the single logical plan of one record
  // under one rule version. Idempotent: re-running the sync for an
  // unchanged record changes nothing.
  private async syncDateRelativePlan(tx: TenantTransaction, args: {
    tenantId: string; appId: string; ruleId: string; ruleVersion: number;
    cfg: AutomationRuleConfig;
    record: { id: string; data: Record<string, unknown>; createdAt: Date | string; deletedAt: Date | string | null };
  }) {
    const relative = this.dateRelativeConfigOf(args.cfg);
    if (!relative) return;
    const key = dateRelativeScheduleKey(relative);
    const scope = and(eq(automationSchedules.tenantId, args.tenantId),
      eq(automationSchedules.ruleId, args.ruleId), eq(automationSchedules.ruleVersion, args.ruleVersion),
      eq(automationSchedules.recordId, args.record.id), eq(automationSchedules.scheduleKey, key));
    const [existing] = await tx.select().from(automationSchedules).where(scope);
    const invalidateExisting = async (reason: string) => {
      if (existing?.status !== 'PENDING') return;
      await tx.update(automationSchedules).set({
        status: 'INVALIDATED', invalidatedAt: sql`clock_timestamp()`, invalidationReason: reason,
        claimToken: null, claimedAt: null,
      }).where(scope);
    };
    if (args.record.deletedAt) {
      await invalidateExisting('record-deleted');
      return;
    }
    const sourceDate = this.sourceDateForRecord(relative, args.record);
    if (!sourceDate) {
      await invalidateExisting('date-cleared');
      return;
    }
    const { dueAt } = dateRelativeDueAt(sourceDate, relative);
    if (!existing) {
      await tx.insert(automationSchedules).values({
        tenantId: args.tenantId, appId: args.appId, ruleId: args.ruleId, ruleVersion: args.ruleVersion,
        recordId: args.record.id, scheduleKey: key, dueAt: dueAt.toISOString(), status: 'PENDING',
        sourceDate,
      }).onConflictDoNothing();
      return;
    }
    if (existing.status === 'PENDING') {
      if (existing.sourceDate !== sourceDate || new Date(existing.dueAt).getTime() !== dueAt.getTime()) {
        await tx.update(automationSchedules).set({
          dueAt: dueAt.toISOString(), sourceDate, claimToken: null, claimedAt: null,
        }).where(scope);
      }
      return;
    }
    if (existing.status === 'INVALIDATED') {
      await tx.update(automationSchedules).set({
        status: 'PENDING', dueAt: dueAt.toISOString(), sourceDate,
        invalidatedAt: null, invalidationReason: null, claimToken: null, claimedAt: null, executedAt: null,
      }).where(scope);
      return;
    }
    // Terminal rows (SUCCEEDED / LATE / MISSED / FAILED / CANCELLED) are
    // the execution evidence for their source date: they only reopen
    // when the source date itself moved, which is a new logical plan
    // wearing the same identity (the run history keeps the old proof).
    if (existing.sourceDate !== sourceDate) {
      await tx.update(automationSchedules).set({
        status: 'PENDING', dueAt: dueAt.toISOString(), sourceDate,
        invalidatedAt: null, invalidationReason: null, claimToken: null, claimedAt: null, executedAt: null,
      }).where(scope);
    }
  }

  private async syncDateRelativePlanForEvent(tx: TenantTransaction, tenantId: string,
    candidate: { rule: typeof automationRules.$inferSelect; version: typeof automationRuleVersions.$inferSelect },
    event: { appId: string; recordId: string }) {
    const [record] = await tx.select().from(records).where(and(
      eq(records.tenantId, tenantId), eq(records.appId, event.appId), eq(records.id, event.recordId)));
    if (!record) {
      await tx.update(automationSchedules).set({
        status: 'INVALIDATED', invalidatedAt: sql`clock_timestamp()`, invalidationReason: 'record-deleted',
        claimToken: null, claimedAt: null,
      }).where(and(eq(automationSchedules.tenantId, tenantId),
        eq(automationSchedules.ruleId, candidate.rule.id),
        eq(automationSchedules.ruleVersion, candidate.version.version),
        eq(automationSchedules.recordId, event.recordId), eq(automationSchedules.status, 'PENDING')));
      return;
    }
    await this.syncDateRelativePlan(tx, {
      tenantId, appId: event.appId, ruleId: candidate.rule.id, ruleVersion: candidate.version.version,
      cfg: this.configOf(candidate.version), record,
    });
  }

  private async invalidateDateRelativePlans(tx: TenantTransaction, tenantId: string, ruleId: string,
    reason: string, scope: { exceptVersion?: number; onlyVersion?: number } = {}) {
    await tx.update(automationSchedules).set({
      status: 'INVALIDATED', invalidatedAt: sql`clock_timestamp()`, invalidationReason: reason,
      claimToken: null, claimedAt: null,
    }).where(and(
      eq(automationSchedules.tenantId, tenantId), eq(automationSchedules.ruleId, ruleId),
      eq(automationSchedules.status, 'PENDING'),
      scope.onlyVersion !== undefined ? eq(automationSchedules.ruleVersion, scope.onlyVersion) : undefined,
      scope.exceptVersion !== undefined ? sql`${automationSchedules.ruleVersion} <> ${scope.exceptVersion}` : undefined,
    ));
    // Invalidated plans must be regenerated by a fresh scan if the rule
    // becomes eligible again, so the affected backfill jobs restart from
    // a null cursor (the worker only processes jobs of eligible rules,
    // so a reset job for a disabled rule simply waits).
    await tx.update(automationDateBackfills).set({
      status: 'RUNNING', cursorRecordId: null, processedCount: 0, updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(automationDateBackfills.tenantId, tenantId), eq(automationDateBackfills.ruleId, ruleId),
      scope.onlyVersion !== undefined ? eq(automationDateBackfills.ruleVersion, scope.onlyVersion) : undefined,
      scope.exceptVersion !== undefined ? sql`${automationDateBackfills.ruleVersion} <> ${scope.exceptVersion}` : undefined,
    ));
  }

  private async ensureDateBackfill(tx: TenantTransaction, tenantId: string, appId: string,
    ruleId: string, version: typeof automationRuleVersions.$inferSelect) {
    if (!this.dateRelativeConfigOf(this.configOf(version))) return null;
    const [job] = await tx.insert(automationDateBackfills).values({
      tenantId, appId, ruleId, ruleVersion: version.version, status: 'RUNNING',
    }).onConflictDoNothing().returning();
    if (job) return job;
    const [existing] = await tx.select().from(automationDateBackfills).where(and(
      eq(automationDateBackfills.tenantId, tenantId), eq(automationDateBackfills.ruleId, ruleId),
      eq(automationDateBackfills.ruleVersion, version.version)));
    return existing ?? null;
  }

  // Lazily create backfill jobs for enabled date-relative rules with an
  // active grant (defensive: publish/enable/grant hooks create them
  // eagerly, mirroring ensureCadencePlans).
  private async ensureDateBackfills(tx: TenantTransaction, context: TenantContext) {
    const candidates = await tx.select({ rule: automationRules, version: automationRuleVersions })
      .from(automationRules).innerJoin(automationRuleVersions, and(
        eq(automationRuleVersions.tenantId, automationRules.tenantId),
        eq(automationRuleVersions.appId, automationRules.appId),
        eq(automationRuleVersions.ruleId, automationRules.id),
        eq(automationRuleVersions.version, automationRules.currentVersion),
      )).innerJoin(automationGrants, and(
        eq(automationGrants.tenantId, automationRules.tenantId),
        eq(automationGrants.ruleId, automationRules.id),
        eq(automationGrants.ruleVersion, automationRuleVersions.version),
        isNull(automationGrants.revokedAt),
      )).where(and(eq(automationRules.tenantId, context.tenantId),
        eq(automationRules.enabled, true), isNull(automationRules.archivedAt),
        isNull(automationRules.authPausedAt),
        eq(automationRuleVersions.status, 'published'),
        sql`${automationRuleVersions.trigger}->>'eventType' = 'schedule.dateRelative'`));
    for (const { rule, version } of candidates) {
      await this.ensureDateBackfill(tx, context.tenantId, rule.appId, rule.id, version);
    }
  }

  async processDateRelativeSchedules(context: TenantContext, options: {
    now?: Date; batchLimit?: number; claimLeaseMs?: number;
    lateWindowMs?: number; missedAlertThreshold?: number; onTimeGraceMs?: number;
  } = {}) {
    const now = options.now ?? new Date();
    const batchLimit = options.batchLimit ?? AUTOMATION_SCHEDULE_BATCH_LIMIT;
    const leaseMs = options.claimLeaseMs ?? AUTOMATION_SCHEDULE_CLAIM_LEASE_MS;
    const lateWindowMs = options.lateWindowMs ?? AUTOMATION_DATE_RELATIVE_LATE_WINDOW_MS;
    const missedAlertThreshold = options.missedAlertThreshold ?? AUTOMATION_DATE_RELATIVE_MISSED_ALERT_THRESHOLD;
    const graceMs = options.onTimeGraceMs ?? AUTOMATION_SCHEDULE_ON_TIME_GRACE_MS;
    const totals = {
      backfilledRecords: 0, backfillJobsCompleted: 0, claimed: 0,
      executed: 0, late: 0, missed: 0, invalidated: 0, cancelled: 0, failed: 0,
    };

    // Pass A: stock backfill (checkpointed, resumable, never executes).
    const jobs = await withTenantTransaction(context, async (tx) => {
      await this.ensureDateBackfills(tx, context);
      return tx.select().from(automationDateBackfills).where(and(
        eq(automationDateBackfills.tenantId, context.tenantId),
        eq(automationDateBackfills.status, 'RUNNING'),
      )).orderBy(automationDateBackfills.createdAt, automationDateBackfills.id);
    });
    for (const job of jobs) {
      const outcome = await this.processDateBackfill(context, job, batchLimit);
      totals.backfilledRecords += outcome.processed;
      if (outcome.completed) totals.backfillJobsCompleted++;
    }

    // Pass B: consume due plans.
    const dueIds = await withTenantTransaction(context, async (tx) => {
      const rows = await tx.execute(sql`
        SELECT id FROM automation_schedules
        WHERE tenant_id = ${context.tenantId} AND status = 'PENDING' AND due_at <= ${now.toISOString()}
        ORDER BY due_at, id LIMIT ${batchLimit}
      `);
      return (rows.rows as { id: string }[]).map(({ id }) => id);
    });
    let missedSample: typeof automationSchedules.$inferSelect | null = null;
    for (const planId of dueIds) {
      const outcome = await this.processDateRelativePlan(context, planId, { now, leaseMs, lateWindowMs, graceMs });
      if (!outcome) continue;
      totals.claimed++;
      if (outcome.executed) totals.executed++;
      if (outcome.late) totals.late++;
      if (outcome.missed) { totals.missed++; missedSample ??= outcome.plan; }
      if (outcome.invalidated) totals.invalidated++;
      if (outcome.cancelled) totals.cancelled++;
      if (outcome.failed) totals.failed++;
    }

    // Pass C: aggregated MISSED alert (one summary per tenant per day,
    // never one message per missed plan).
    if (totals.missed >= missedAlertThreshold && missedSample) {
      const sample: typeof automationSchedules.$inferSelect = missedSample;
      await withTenantTransaction(context, async (tx) => {
        const recent = await tx.execute(sql`
          SELECT 1 AS hit FROM automation_audit_events
          WHERE tenant_id = ${context.tenantId} AND action = 'SCHEDULE_MISSED_ALERT'
            AND occurred_at >= clock_timestamp() - interval '24 hours' LIMIT 1
        `);
        if (recent.rows.length) return;
        await tx.insert(automationAuditEvents).values({
          tenantId: context.tenantId, appId: sample.appId, ruleId: sample.ruleId, ruleVersion: sample.ruleVersion,
          ...auditActor(context), action: 'SCHEDULE_MISSED_ALERT',
          details: { missedCount: totals.missed, threshold: missedAlertThreshold },
        });
        const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
          eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.isAdmin, true),
          isNull(tenantMembers.disabledAt)));
        for (const { userId } of admins) await tx.insert(notifications).values({
          tenantId: context.tenantId, userId, sourceType: 'SYSTEM',
          ruleKey: 'AUTOMATION_SCHEDULE_MISSED',
          title: 'Date-relative reminders were missed',
          body: `${totals.missed} date-relative reminder plans passed the 24-hour late window and were marked MISSED without executing.`,
          sourceEventId: sample.id, dedupKey: `automation-schedule-missed:${context.tenantId}:${now.toISOString().slice(0, 10)}`,
          eventType: 'AUTOMATION_SCHEDULE_MISSED', targetRole: 'TENANT_ADMIN',
          payload: { missedCount: totals.missed, threshold: missedAlertThreshold }, emailState: 'skipped',
        }).onConflictDoNothing();
      });
    }
    return totals;
  }

  // One backfill batch for one rule version: stable id cursor, at most
  // batchLimit records, checkpoint persisted per record in the same
  // transaction as that record's plan sync. Backfill only writes plans;
  // it never executes them (past-due stock is left for the due pass,
  // which applies the brief's late/MISSED rules instead of bursting).
  private async processDateBackfill(context: TenantContext,
    job: typeof automationDateBackfills.$inferSelect, batchLimit: number) {
    const prepared = await withTenantTransaction(context, async (tx) => {
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.id, job.ruleId)));
      const version = rule?.currentVersion === job.ruleVersion
        ? await this.readVersion(tx, context, job.appId, job.ruleId, job.ruleVersion).catch(() => null) : null;
      const [grant] = version ? await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, job.ruleId),
        eq(automationGrants.ruleVersion, job.ruleVersion), isNull(automationGrants.revokedAt))) : [];
      const cfg = version ? this.configOf(version) : null;
      if (!rule?.enabled || rule.archivedAt || !version || version.status !== 'published' || !grant || !cfg ||
        !this.dateRelativeConfigOf(cfg) ||
        !await this.grantCoversExecution(tx, context.tenantId, job.appId, cfg, grant)) {
        // P3-D wave3 (appendix-4 item 3a): a job whose rule is currently
        // ineligible must WAIT in RUNNING, not be marked COMPLETED.
        // COMPLETED is terminal for the worker (only RUNNING jobs are
        // picked up), so marking it here silently stranded the stock
        // records after the rule became eligible again: the invalidate
        // hooks reset the job to RUNNING, but a worker pass in the
        // ineligible window flipped it back to COMPLETED and no path
        // revived it. Leaving it RUNNING matches the invalidate hooks'
        // documented intent (a reset job for a disabled rule simply
        // waits).
        return null;
      }
      return { cfg };
    });
    if (!prepared) return { processed: 0, completed: false };
    let cursor = job.cursorRecordId;
    let processed = job.processedCount;
    let batchProcessed = 0;
    const candidates = await withTenantTransaction(context, async (tx) => tx.select().from(records).where(and(
      eq(records.tenantId, context.tenantId), eq(records.appId, job.appId), isNull(records.deletedAt),
      cursor ? sql`${records.id} > ${cursor}` : undefined,
    )).orderBy(records.id).limit(batchLimit));
    for (const candidate of candidates) {
      await withTenantTransaction(context, async (tx) => {
        await this.syncDateRelativePlan(tx, {
          tenantId: context.tenantId, appId: job.appId, ruleId: job.ruleId, ruleVersion: job.ruleVersion,
          cfg: prepared.cfg, record: candidate,
        });
        processed++;
        batchProcessed++;
        cursor = candidate.id;
        await tx.update(automationDateBackfills).set({
          cursorRecordId: candidate.id, processedCount: processed, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(automationDateBackfills.tenantId, context.tenantId),
          eq(automationDateBackfills.id, job.id)));
      });
    }
    let completed = candidates.length < batchLimit;
    if (!completed) {
      const remaining = await withTenantTransaction(context, async (tx) => tx.select({ id: records.id }).from(records)
        .where(and(eq(records.tenantId, context.tenantId), eq(records.appId, job.appId),
          isNull(records.deletedAt), sql`${records.id} > ${cursor}`)).limit(1));
      completed = remaining.length === 0;
    }
    if (completed) {
      await withTenantTransaction(context, async (tx) => {
        await tx.update(automationDateBackfills).set({
          status: 'COMPLETED', updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(automationDateBackfills.tenantId, context.tenantId),
          eq(automationDateBackfills.id, job.id), eq(automationDateBackfills.status, 'RUNNING')));
      });
    }
    return { processed: batchProcessed, completed };
  }

  // Claim and consume one due date-relative plan. The claim is a single
  // conditional UPDATE (exactly one worker wins); a claimed plan whose
  // worker died becomes claimable again after the lease, and the run
  // idempotency key (which embeds the plan identity) makes resumption
  // duplicate-safe.
  private async processDateRelativePlan(context: TenantContext, planId: string, options: {
    now: Date; leaseMs: number; lateWindowMs: number; graceMs: number;
  }) {
    const { now, leaseMs, lateWindowMs, graceMs } = options;
    const claimToken = randomUUID();
    const claimed = await withTenantTransaction(context, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE automation_schedules
        SET claim_token = ${claimToken}, claimed_at = ${now.toISOString()}
        WHERE tenant_id = ${context.tenantId} AND id = ${planId} AND status = 'PENDING'
          AND (claim_token IS NULL OR claimed_at <= ${new Date(now.getTime() - leaseMs).toISOString()})
        RETURNING id
      `);
      return result.rows.length > 0;
    });
    if (!claimed) return null;
    return withTenantTransaction(context, async (tx) => {
      const [plan] = await tx.select().from(automationSchedules).where(and(
        eq(automationSchedules.tenantId, context.tenantId), eq(automationSchedules.id, planId)));
      if (!plan || plan.status !== 'PENDING' || plan.claimToken !== claimToken) return null;
      const finalize = async (status: string, extra: {
        invalidated?: boolean; reason?: string; executed?: boolean;
      } = {}) => {
        await tx.update(automationSchedules).set({
          status, claimToken: null, claimedAt: null,
          executedAt: extra.executed ? sql`clock_timestamp()` : plan.executedAt,
          invalidatedAt: extra.invalidated ? sql`clock_timestamp()` : plan.invalidatedAt,
          invalidationReason: extra.reason ?? plan.invalidationReason,
        }).where(and(eq(automationSchedules.tenantId, context.tenantId),
          eq(automationSchedules.id, plan.id), eq(automationSchedules.claimToken, claimToken)));
      };
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.id, plan.ruleId)));
      const version = rule?.currentVersion === plan.ruleVersion
        ? await this.readVersion(tx, context, plan.appId, plan.ruleId, plan.ruleVersion).catch(() => null) : null;
      const [grant] = version ? await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, plan.ruleId),
        eq(automationGrants.ruleVersion, plan.ruleVersion), isNull(automationGrants.revokedAt))) : [];
      const cfg = version ? this.configOf(version) : null;
      const relative = cfg ? this.dateRelativeConfigOf(cfg) : null;
      if (!rule?.enabled || rule.archivedAt || !version || version.status !== 'published' || !cfg || !relative) {
        await finalize('INVALIDATED', {
          invalidated: true,
          reason: !rule?.enabled || rule.archivedAt ? 'rule-disabled' : 'version-superseded',
        });
        return { plan, invalidated: true };
      }
      if (!grant || !await this.grantCoversExecution(tx, context.tenantId, plan.appId, cfg, grant)) {
        await this.latchAuthorizationPause(tx, context, plan.appId, plan.ruleId, plan.ruleVersion);
        await finalize('INVALIDATED', { invalidated: true, reason: 'grant-revoked' });
        return { plan, invalidated: true };
      }
      const [record] = await tx.select().from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, plan.appId), eq(records.id, plan.recordId)));
      if (!record || record.deletedAt) {
        await finalize('INVALIDATED', { invalidated: true, reason: 'record-deleted' });
        return { plan, invalidated: true };
      }
      const lateMs = now.getTime() - new Date(plan.dueAt).getTime();
      if (lateMs > lateWindowMs) {
        await finalize('MISSED');
        return { plan, missed: true };
      }
      const currentSource = this.sourceDateForRecord(relative, record);
      if (currentSource !== plan.sourceDate) {
        await finalize('INVALIDATED', { invalidated: true, reason: 'date-changed' });
        return { plan, invalidated: true };
      }
      const matches = evaluateGroup(record.data, cfg.conditions.eventSnapshot, []) &&
        evaluateGroup(record.data, cfg.conditions.currentState, []);
      if (!matches) {
        await finalize('CANCELLED', { invalidated: true, reason: 'conditions-not-met' });
        return { plan, cancelled: true };
      }
      const late = lateMs > graceMs;
      // B1: the run identity embeds the plan source date. A terminal
      // plan reopened by a date change is a NEW logical execution
      // for the new date and must not adopt the old date run;
      // replaying the SAME source date keeps the same identity,
      // so crash recovery still adopts the existing run and
      // never executes or notifies twice.
      const identity = `${plan.appId}:date-relative:${plan.ruleId}:${plan.ruleVersion}:${plan.scheduleKey}:${plan.recordId}:${plan.sourceDate}`;
      const [existingRun] = await tx.select({ id: automationRuns.id, status: automationRuns.status, startedAt: automationRuns.startedAt })
        .from(automationRuns).where(and(eq(automationRuns.tenantId, context.tenantId),
          eq(automationRuns.idempotencyKey, identity)));
      if (existingRun) {
        // A previous worker created the run but died before finalizing
        // the plan: adopt the run's outcome, never execute twice.
        // P3-D wave3 (appendix-4 item 4): lateness is judged from the
        // adopted run's own start time, not from the recovery moment --
        // a run that executed on time must not be re-labelled LATE just
        // because the plan row was finalized late.
        const succeeded = existingRun.status === 'SUCCEEDED';
        const runLate = new Date(existingRun.startedAt).getTime() - new Date(plan.dueAt).getTime() > graceMs;
        await finalize(succeeded ? (runLate ? 'LATE' : 'SUCCEEDED') : 'FAILED', { executed: succeeded });
        return { plan, executed: succeeded, late: succeeded && runLate, failed: !succeeded };
      }
      const runId = randomUUID();
      const batchId = randomUUID();
      // startedAt is written from this pass's authoritative `now`, never
      // left to the DB wall-clock default: adoption lateness compares
      // run.startedAt against plan.dueAt, so the two must share one
      // time frame (P2 fix: automation-startedat).
      const [run] = await tx.insert(automationRuns).values({
        id: runId, tenantId: context.tenantId, appId: plan.appId, ruleId: plan.ruleId,
        ruleVersion: plan.ruleVersion, eventId: null,
        triggerIdentity: `date-relative:${plan.scheduleKey}:${plan.sourceDate}`,
        idempotencyKey: identity, recordId: plan.recordId, batchId,
        rootCausationId: batchId, parentRunId: null, causationDepth: 1,
        originRuleId: plan.ruleId, originActionId: null, status: 'RUNNING',
        startedAt: now.toISOString(),
      }).onConflictDoNothing().returning();
      if (!run) {
        // P3-D wave3 (appendix-4 item 3b): the insert lost a race -- a
        // concurrent worker created the run for this exact identity
        // between our existence check and the insert. Adopt that run's
        // outcome (same rule as the existingRun path above) instead of
        // stamping the plan FAILED while the real run may have
        // succeeded; lateness again follows the run's own start time.
        const [raced] = await tx.select({ status: automationRuns.status, startedAt: automationRuns.startedAt })
          .from(automationRuns).where(and(eq(automationRuns.tenantId, context.tenantId),
            eq(automationRuns.idempotencyKey, identity)));
        if (raced) {
          const succeeded = raced.status === 'SUCCEEDED';
          const runLate = new Date(raced.startedAt).getTime() - new Date(plan.dueAt).getTime() > graceMs;
          await finalize(succeeded ? (runLate ? 'LATE' : 'SUCCEEDED') : 'FAILED', { executed: succeeded });
          return { plan, executed: succeeded, late: succeeded && runLate, failed: !succeeded };
        }
        await finalize('FAILED', {});
        return { plan, failed: true };
      }
      const actionRows: { action: AutomationRuleConfig['actions'][number];
        row: { actionId: string; idempotencyKey: string } }[] = [];
      for (const [position, action] of cfg.actions.entries()) {
        const [row] = await tx.insert(automationRunActions).values({
          tenantId: context.tenantId, appId: plan.appId, runId: run.id, actionId: action.actionId,
          position, status: 'PENDING', idempotencyKey: `${identity}:${action.actionId}`,
        }).onConflictDoNothing().returning();
        if (row) actionRows.push({ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } });
      }
      await this.executeActions(tx, { tenantId: context.tenantId, userId: grant.approvedBy }, {
        runId: run.id, appId: plan.appId, ruleId: plan.ruleId,
        rootCausationId: run.rootCausationId, causationDepth: run.causationDepth,
        cfg, record: serializeRecord(record), eventId: null, actionRows,
        readableFieldIds: grant.readableFieldIds,
      });
      const [finished] = await tx.select({ status: automationRuns.status }).from(automationRuns)
        .where(and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, run.id)));
      const succeeded = finished?.status === 'SUCCEEDED';
      await finalize(succeeded ? (late ? 'LATE' : 'SUCCEEDED') : 'FAILED', { executed: succeeded });
      return { plan, executed: succeeded, late: succeeded && late, failed: !succeeded };
    });
  }

  // ---------------------------------------------------------------------
  // P3-B action execution engine. Actions run sequentially inside the
  // caller's transaction; each action executes in its own savepoint so a
  // failing action rolls back only itself (brief §7: non-atomic chain —
  // earlier successful actions stay committed). The executing identity is
  // always the grant approver (approver-delegated context, brief F4).
  // ---------------------------------------------------------------------

  private async grantCoversExecution(tx: TenantTransaction, tenantId: string, appId: string,
    cfg: AutomationRuleConfig, grant: typeof automationGrants.$inferSelect) {
    if (grant.revokedAt || grant.sourceAppId !== appId) return false;
    const relevantIds = fieldsFor(cfg);
    if (![...relevantIds].every((id) => grant.readableFieldIds.includes(id))) return false;
    // J5-3: a file-watch trigger WRITES its mapped target fields when it
    // materializes a record; those targets are part of the grant surface
    // exactly like action target fields.
    if (cfg.trigger.connectorFileWatch &&
      !cfg.trigger.connectorFileWatch.fileMappings.every(({ targetFieldId }) => grant.writableFieldIds.includes(targetFieldId))) return false;
    // J5-5: the Excel row watch materializes records the same way;
    // its row-mapping targets are grant surface too.
    if (cfg.trigger.connectorExcelWatch &&
      !cfg.trigger.connectorExcelWatch.rowMappings.every(({ targetFieldId }) => grant.writableFieldIds.includes(targetFieldId))) return false;
    if (!cfg.actions.every((action) => grant.allowedOperations.includes(action.type) &&
      (!action.targetAppId || grant.targetAppIds.includes(action.targetAppId)) &&
      (action.targetFieldIds ?? []).every((id) => grant.writableFieldIds.includes(id)))) return false;
    const grantor = { tenantId, userId: grant.approvedBy };
    try {
      const source = await this.schema.access(tx, grantor, appId, 'view');
      if ([...relevantIds].some((id) => !this.authorization.fieldDecision(source.access, id, 'view').allowed)) return false;
      for (const action of cfg.actions) if (action.targetAppId) {
        const target = await this.schema.access(tx, grantor, action.targetAppId, 'edit');
        if ((action.targetFieldIds ?? []).some((id) => !this.authorization.fieldDecision(target.access, id, 'edit').allowed)) return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Contract II B-03: when execution-time grant revalidation fails (member
   * change, app moved, space visibility change, grant revoked), the rule
   * latches into paused-pending-reauthorization instead of silently skipping
   * on every later trigger. A fresh grant approval is the reauthorization
   * act that clears the latch (see the grant approval flow).
   */
  private async latchAuthorizationPause(tx: TenantTransaction, context: TenantContext,
    appId: string, ruleId: string, ruleVersion: number) {
    const [updated] = await tx.update(automationRules).set({
      authPausedAt: sql`clock_timestamp()`, authPauseReason: 'grant-reauthorization-required',
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
      eq(automationRules.id, ruleId), isNull(automationRules.authPausedAt))).returning({ id: automationRules.id });
    if (!updated) return;
    await tx.insert(automationAuditEvents).values({
      tenantId: context.tenantId, appId, ruleId, ruleVersion,
      ...auditActor(context), action: 'AUTHORIZATION_PAUSED',
      details: { reason: 'grant-reauthorization-required' },
    });
    await this.invalidateCadencePlans(tx, context.tenantId, ruleId, 'authorization-paused');
    await this.invalidateDateRelativePlans(tx, context.tenantId, ruleId, 'authorization-paused');
  }

  private async resolveNotifyRecipients(tx: TenantTransaction, tenantId: string, appId: string,
    record: RecordResponse, notify: NonNullable<AutomationRuleConfig['actions'][number]['notify']>) {
    const wanted = new Set<string>(notify.recipientUserIds ?? []);
    if (notify.recipientGroupIds?.length) {
      const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers).where(and(
        eq(groupMembers.tenantId, tenantId), inArray(groupMembers.groupId, notify.recipientGroupIds)));
      for (const { userId } of members) wanted.add(userId);
    }
    if (notify.recipientFieldId) {
      // User fields store either a bare user id or a JSON array of ids.
      const raw = record.data[notify.recipientFieldId];
      if (raw) {
        let ids = [raw];
        try {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) ids = parsed.map(String);
          else if (typeof parsed === 'string') ids = [parsed];
        } catch { /* bare id */ }
        for (const id of ids) wanted.add(id);
      }
    }
    if (notify.recipientAssignee) {
      const assignees = await tx.select({ userId: workflowAssignments.userId }).from(workflowAssignments).where(and(
        eq(workflowAssignments.tenantId, tenantId), eq(workflowAssignments.appId, appId),
        eq(workflowAssignments.recordId, record.id), eq(workflowAssignments.active, true)));
      for (const { userId } of assignees) wanted.add(userId);
    }
    if (!wanted.size) return [];
    const active = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, tenantId), inArray(tenantMembers.userId, [...wanted]),
      isNull(tenantMembers.disabledAt)));
    return active.map(({ userId }) => userId);
  }

  private planFieldUpdate(fields: FieldDefinition[], record: RecordResponse,
    update: NonNullable<AutomationRuleConfig['actions'][number]['updates']>[number]) {
    const field = fields.find((entry) => entry.fieldId === update.fieldId);
    if (!field) throw codedError('UPDATE_FIELD_NOT_FOUND', 'Update field is not in the record schema: ' + update.fieldId);
    const currentRaw = Object.hasOwn(record.data, update.fieldId) ? record.data[update.fieldId] : undefined;
    if (update.mode === 'clear') return { kind: 'value' as const, value: undefined, changed: currentRaw !== undefined };
    let raw: string | undefined;
    if (update.mode === 'copy') {
      raw = update.sourceFieldId ? record.data[update.sourceFieldId] : undefined;
    } else if (update.mode === 'set') {
      raw = update.value === undefined || update.value === null ? undefined
        : typeof update.value === 'string' ? update.value
          : typeof update.value === 'object' ? JSON.stringify(update.value) : String(update.value);
    } else {
      let current: Decimal;
      try {
        current = currentRaw === undefined || currentRaw === '' ? new Decimal(0) : new Decimal(currentRaw);
        const delta = new Decimal(String(update.value));
        raw = (update.mode === 'increment' ? current.plus(delta) : current.minus(delta)).toString();
      } catch {
        throw codedError('INCREMENT_NON_NUMERIC', 'Field value or step is not numeric: ' + update.fieldId);
      }
    }
    if (raw === undefined) return { kind: 'value' as const, value: undefined, changed: currentRaw !== undefined };
    const normalized = normalizeValue(field.type, raw, field.options);
    if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + update.fieldId);
    return { kind: 'value' as const, value: normalized, changed: automationUpdateNeeded(currentRaw, normalized) };
  }

  private planCreateData(record: RecordResponse,
    action: AutomationRuleConfig['actions'][number]) {
    const data: Record<string, string> = {};
    for (const mapping of action.mappings ?? []) {
      if (mapping.mode === 'constant') {
        if (mapping.value === undefined) continue;
        data[mapping.targetFieldId] = typeof mapping.value === 'string' ? mapping.value
          : typeof mapping.value === 'object' ? JSON.stringify(mapping.value) : String(mapping.value);
      } else {
        const value = mapping.sourceFieldId ? record.data[mapping.sourceFieldId] : undefined;
        if (value !== undefined) data[mapping.targetFieldId] = value;
      }
    }
    return data;
  }

  private async executeActions(tx: TenantTransaction, delegated: TenantContext, args: {
    runId: string; appId: string; ruleId: string; rootCausationId: string; causationDepth: number;
    cfg: AutomationRuleConfig; record: RecordResponse; eventId: string | null;
    actionRows: { action: AutomationRuleConfig['actions'][number];
      row: { actionId: string; idempotencyKey: string } }[];
    readableFieldIds: string[];
  }) {
    let record = args.record;
    const runScope = and(eq(automationRuns.tenantId, delegated.tenantId), eq(automationRuns.id, args.runId));
    for (const { action, row } of args.actionRows) {
      const [existing] = await tx.select({ status: automationRunActions.status }).from(automationRunActions)
        .where(and(eq(automationRunActions.tenantId, delegated.tenantId),
          eq(automationRunActions.runId, args.runId), eq(automationRunActions.actionId, row.actionId)));
      if (existing?.status === 'SUCCEEDED') continue;
      const causation = automationActionCausation({
        id: args.runId, rootCausationId: args.rootCausationId,
        causationDepth: args.causationDepth, ruleId: args.ruleId,
      }, action.actionId);
      const rowScope = and(eq(automationRunActions.tenantId, delegated.tenantId),
        eq(automationRunActions.runId, args.runId), eq(automationRunActions.actionId, row.actionId));
      try {
        const result = await tx.transaction(async (sp) => this.executeAction(sp as TenantTransaction, delegated, {
          appId: args.appId, ruleId: args.ruleId, runId: args.runId, action, record,
          eventId: args.eventId, causation, idempotencyKey: row.idempotencyKey,
          readableFieldIds: args.readableFieldIds,
        }));
        if (result.record) record = result.record;
        await tx.update(automationRunActions).set({
          status: 'SUCCEEDED', resultRef: result.resultRef, errorCode: null,
          attemptCount: sql`${automationRunActions.attemptCount} + 1`, completedAt: sql`clock_timestamp()`,
        }).where(rowScope);
      } catch (error) {
        const code = actionErrorCode(error, action.type);
        await tx.update(automationRunActions).set({
          status: 'FAILED', errorCode: code,
          attemptCount: sql`${automationRunActions.attemptCount} + 1`, completedAt: sql`clock_timestamp()`,
        }).where(rowScope);
        await tx.update(automationRuns).set({
          status: 'FAILED', completedAt: sql`clock_timestamp()`,
          lastError: `${action.actionId}: ${code}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
        }).where(runScope);
        if (action.type.startsWith('CONNECTOR_')) {
          // J5: the per-action savepoint has rolled back by now; land the
          // failure notification / connection expiry marking in the outer
          // run transaction so they commit with the FAILED run.
          await applyConnectorFailureSideEffects(tx, delegated, {
            appId: args.appId, runId: args.runId, ruleId: args.ruleId, actionId: action.actionId,
            errorNotifyEmail: action.connector?.errorNotifyEmail, error,
          });
        }
        return { status: 'FAILED' as const, failedActionId: action.actionId, errorCode: code };
      }
    }
    await tx.update(automationRuns).set({
      status: 'SUCCEEDED', lastError: null, completedAt: sql`clock_timestamp()`,
    }).where(runScope);
    return { status: 'SUCCEEDED' as const };
  }

  private async executeAction(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; ruleId: string; runId: string;
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    eventId: string | null; causation: ReturnType<typeof automationActionCausation>;
    idempotencyKey: string; readableFieldIds: string[];
  }): Promise<{ resultRef: string; record?: RecordResponse }> {
    switch (args.action.type) {
      case 'NOTIFY': return this.executeNotify(tx, delegated, args);
      case 'UPDATE_FIELDS': return this.executeUpdateFields(tx, delegated, args);
      case 'CREATE_RECORD': return this.executeCreateRecord(tx, delegated, args);
      case 'ADVANCE_WORKFLOW': return this.executeAdvanceWorkflow(tx, delegated, args);
      case 'WEBHOOK': return this.executeWebhook(tx, delegated, args);
      case 'CONNECTOR_TEAMS_POST':
      case 'CONNECTOR_OUTLOOK_EVENT':
      case 'CONNECTOR_OUTLOOK_MAIL':
      case 'CONNECTOR_ONEDRIVE_UPLOAD':
      case 'CONNECTOR_ONEDRIVE_DOWNLOAD':
      case 'CONNECTOR_SHAREPOINT_UPLOAD':
      case 'CONNECTOR_SHAREPOINT_DOWNLOAD':
      case 'CONNECTOR_SHAREPOINT_CREATE_FOLDER':
      case 'CONNECTOR_SHAREPOINT_APPEND_ITEM':
      case 'CONNECTOR_EXCEL_APPEND_ROW':
      case 'CONNECTOR_EXCEL_UPDATE_ROW':
      case 'CONNECTOR_EXCEL_SET_CELL': return this.executeConnector(tx, delegated, args);
      default: throw codedError('ACTION_TYPE_UNSUPPORTED', 'Unsupported action type: ' + args.action.type);
    }
  }

  /** J5 wave 1: connector actions render their templates with the same
   * masking rules as NOTIFY (the readable field set of the run), then hand
   * the rendered payload to the connector executor in connectors.ts. */
  private async executeConnector(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; ruleId: string; runId: string; idempotencyKey: string;
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    eventId: string | null; readableFieldIds: string[]; causation: ReturnType<typeof automationActionCausation>;
  }) {
    const connector = args.action.connector!;
    const readable = new Set(args.readableFieldIds);
    const render = (template: string | undefined) => template === undefined
      ? undefined : renderTemplate(template, args.record.data, readable);
    // J5-5: Excel column values resolve HERE, under the same masking
    // rules as templates: a source field outside the run's readable
    // set resolves to the empty string, never to the stored value.
    const excelValues = connector.excelColumns?.map((entry) => ({
      column: entry.column,
      value: entry.mode === 'source'
        ? (entry.sourceFieldId && readable.has(entry.sourceFieldId)
          ? excelCellToString(args.record.data[entry.sourceFieldId]) : '')
        : excelCellToString(entry.value),
    }));
    const result = await executeConnectorAction(this.connectorDeps, tx, delegated, {
      appId: args.appId, runId: args.runId, ruleId: args.ruleId,
      input: {
        type: args.action.type as ConnectorActionType,
        connectionId: connector.connectionId,
        teamId: connector.teamId, channelId: connector.channelId, calendarId: connector.calendarId,
        message: render(connector.message), subject: render(connector.subject), body: render(connector.body),
        start: connector.start, end: connector.end, durationMinutes: connector.durationMinutes,
        timeZone: connector.timeZone, toRecipients: connector.toRecipients,
        errorNotifyEmail: connector.errorNotifyEmail,
        sourceFieldId: connector.sourceFieldId,
        folderPath: render(connector.folderPath),
        itemId: connector.itemId, itemPath: render(connector.itemPath),
        targetFieldId: connector.targetFieldId,
        recordId: args.record.id, recordData: args.record.data,
        driveId: connector.driveId,
        siteId: connector.siteId, listId: connector.listId,
        parentItemId: connector.parentItemId,
        folderName: render(connector.folderName),
        // Append-item values resolve here, from the trigger record,
        // under the same readable-field masking as every other
        // record-sourced connector input (the fields are part of
        // fieldsFor, hence of the grant's readable set).
        itemFields: (connector.itemFields ?? []).map((field) => ({
          name: field.name,
          value: field.mode === 'source' ? args.record.data[field.sourceFieldId as string] : field.value,
        })),
        tableName: connector.tableName, keyColumn: connector.keyColumn,
        worksheet: connector.worksheet, cellAddress: connector.cellAddress,
        cellValue: render(connector.cellValue),
        excelValues,
      },
    });
    if (result.createdFileId && connector.targetFieldId) {
      // J5-3 download: attach the fetched file to the trigger record
      // through the normal record-write funnel (revision-checked,
      // event-emitting), replacing nothing that is already attached.
      // Attachment values are stored as a JSON string of file ids.
      let existingIds: string[] = [];
      const existingRaw = args.record.data[connector.targetFieldId];
      if (typeof existingRaw === 'string' && existingRaw) {
        try {
          const parsed: unknown = JSON.parse(existingRaw);
          if (Array.isArray(parsed)) existingIds = parsed.filter((value): value is string => typeof value === 'string');
        } catch { /* a malformed stored value is replaced, not merged */ }
      }
      const updated = await this.recordWrites.persistUpdate(tx, delegated, args.appId, args.record.id,
        { revision: args.record.revision,
          data: { [connector.targetFieldId]: JSON.stringify([...existingIds, result.createdFileId]) } },
        args.causation);
      return { resultRef: result.resultRef, record: updated };
    }
    return { resultRef: result.resultRef };
  }

  /**
   * GPT R3 P0-02: a notification that renders record field values may only
   * reach users who can themselves view that record -- and every templated
   * field -- under the CURRENT authorization (space boundary, then app,
   * record and field ACLs). Returns each accepted recipient with the field
   * set THEY may see, so rendering happens from the recipient's viewpoint,
   * never the executor's.
   */
  private async authorizedNotifyRecipients(tx: TenantTransaction, tenantId: string, appId: string,
    record: RecordResponse, userIds: string[], templateFields: string[]) {
    const accepted: { userId: string; readable: Set<string> }[] = [];
    for (const userId of userIds) {
      const recipient = { tenantId, userId } as TenantContext;
      const grant = await this.schema.access(tx, recipient, appId, 'view').catch((error: unknown) => {
        if (error instanceof NotFoundException) return undefined;
        throw error;
      });
      if (!grant) continue;
      const [visible] = await tx.select({ id: records.id }).from(records).where(and(
        eq(records.tenantId, tenantId), eq(records.appId, appId), eq(records.id, record.id),
        isNull(records.deletedAt), this.authorization.recordScope(grant.access, 'view')));
      if (!visible) continue;
      if (templateFields.some((fieldId) => !this.authorization.fieldDecision(grant.access, fieldId, 'view').allowed)) continue;
      const readable = new Set([...grant.access.types.keys()]
        .filter((fieldId) => this.authorization.fieldDecision(grant.access, fieldId, 'view').allowed));
      accepted.push({ userId, readable });
    }
    return accepted;
  }

  private async executeNotify(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; ruleId: string; runId: string; idempotencyKey: string;
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    eventId: string | null; readableFieldIds: string[];
  }) {
    const notify = args.action.notify ?? {};
    const candidates = await this.resolveNotifyRecipients(tx, delegated.tenantId, args.appId, args.record, notify);
    const templateFields = [...new Set([...templateFieldIds(notify.title), ...templateFieldIds(notify.body)])];
    const recipients = await this.authorizedNotifyRecipients(tx, delegated.tenantId, args.appId,
      args.record, candidates, templateFields);
    if (recipients.length) {
      // R6 L8: automation notifications land through the same merge point
      // as planner notifications. The merge identity binds the triggering
      // record event when there is one; event-less (manual/scheduled) runs
      // use the stable run-action operation identity, never a bare NULL,
      // so distinct manual runs never merge into each other.
      let purpose = 'automation-op';
      if (args.eventId) {
        const [event] = await tx.select({ kind: recordEvents.kind }).from(recordEvents).where(and(
          eq(recordEvents.tenantId, delegated.tenantId), eq(recordEvents.appId, args.appId),
          eq(recordEvents.eventId, args.eventId)));
        purpose = event?.kind === 'workflow-action' ? 'workflow-action'
          : event?.kind === 'created' || event?.kind === 'updated' || event?.kind === 'comment-created'
            ? event.kind : 'automation-op';
      }
      const logicalEvent = args.eventId ? `event:${args.eventId}` : `op:run:${args.runId}:${args.action.actionId}`;
      for (const { userId, readable } of recipients) {
        await mergeNotification(tx, {
          tenantId: delegated.tenantId, userId, appId: args.appId,
          recordId: args.record.id, eventId: args.eventId,
          ruleKey: `automation:${args.ruleId}:${args.action.actionId}`,
          // P3-C C-1: every automation notification carries its run and
          // action idempotency key in the payload, so event-less (manual)
          // notifications can still be reconciled back to exactly one run
          // action by the audit tool.
          payload: {
            runId: args.runId, actionId: args.action.actionId, actionIdempotencyKey: args.idempotencyKey,
            // GPT R3 P0-02-R1: the read path re-checks exactly these fields
            // against the reader's current field ACL before unmasking the
            // stored body. R6 6A precision: only fields actually rendered
            // for this recipient (readable) are evidence; fields that
            // rendered empty contribute nothing to the stored content.
            templateFieldIds: templateFields.filter((fieldId) => readable.has(fieldId)),
          },
          title: renderTemplate(notify.title ?? 'Automation notification', args.record.data, readable),
          body: renderTemplate(notify.body ?? '', args.record.data, readable),
          logicalEvent, purpose, priority: 1, sourceKind: 'automation',
          // R6 6A P1-03-R1: insert-time state is 'pending' for every
          // source; 'skipped' is produced only by a send-time disposition
          // in the email worker, so terminal states stay unambiguous.
          emailState: 'pending',
        });
      }
    }
    return { resultRef: `notified:${recipients.length}` };
  }

  private async executeUpdateFields(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    causation: ReturnType<typeof automationActionCausation>;
  }) {
    const fields = await this.schema.getFields(tx, delegated, args.appId, args.record.schemaVersion);
    const data: RecordData = {};
    let changed = false;
    for (const update of args.action.updates ?? []) {
      const plan = this.planFieldUpdate(fields, args.record, update);
      if (plan.changed) changed = true;
      if (plan.value !== undefined) data[update.fieldId] = plan.value;
    }
    if (!changed) return { resultRef: 'no-progress' };
    const updated = await this.recordWrites.persistUpdate(tx, delegated, args.appId, args.record.id,
      { revision: args.record.revision, data }, args.causation);
    return { resultRef: `revision:${updated.revision}`, record: updated };
  }

  private async executeCreateRecord(tx: TenantTransaction, delegated: TenantContext, args: {
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    causation: ReturnType<typeof automationActionCausation>; idempotencyKey: string;
  }) {
    const targetAppId = args.action.targetAppId!;
    const target = await this.schema.writable(tx, delegated, targetAppId, 'create');
    const byId = new Map(target.fields.map((field) => [field.fieldId, field]));
    const planned = this.planCreateData(args.record, args.action);
    const data: RecordData = {};
    for (const [fieldId, raw] of Object.entries(planned)) {
      const field = byId.get(fieldId);
      if (!field) throw codedError('CREATE_TARGET_FIELD_NOT_FOUND', 'Target field is not in the target application: ' + fieldId);
      const normalized = normalizeValue(field.type, raw, field.options);
      if (normalized === undefined) throw codedError('INVALID_FIELD_VALUE', 'Value is not valid for field ' + fieldId);
      data[fieldId] = normalized;
    }
    const created = await this.recordWrites.persistCreate(tx, delegated, targetAppId, data, target, 'api',
      args.idempotencyKey, args.causation);
    return { resultRef: created.id };
  }

  private async executeAdvanceWorkflow(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; ruleId: string; runId: string;
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    causation: ReturnType<typeof automationActionCausation>;
  }) {
    const result = await this.workflowRuntime.executeAutomation(tx, delegated, args.appId, args.record.id,
      args.action.workflowActionId!, args.causation, { ruleId: args.ruleId, runId: args.runId });
    return { resultRef: `state:${result.state.code}`,
      record: { ...args.record, revision: result.revision, status: result.state.code } };
  }


  // ---------------------------------------------------------------------
  // P3-B run operations: manual trigger (T-4), failed-run retry, run and
  // audit queries (C4), and the 90-day run-history retention policy.
  // ---------------------------------------------------------------------

  retryRun(context: TenantContext, appId: string, runId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [run] = await tx.select().from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId), eq(automationRuns.id, runId)));
      if (!run) throw new NotFoundException('Automation run not found');
      if (run.status !== 'FAILED') throw new ConflictException('Only failed runs can be retried');
      const version = await this.readVersion(tx, context, appId, run.ruleId, run.ruleVersion);
      const cfg = this.configOf(version);
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, run.ruleId),
        eq(automationGrants.ruleVersion, run.ruleVersion)));
      if (!grant || grant.revokedAt) throw new ConflictException('The automation grant is no longer active');
      if (!await this.grantCoversExecution(tx, context.tenantId, appId, cfg, grant)) {
        throw new ConflictException('The automation grant no longer covers this rule version');
      }
      const [recordRow] = await tx.select().from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, run.recordId),
        isNull(records.deletedAt)));
      if (!recordRow) throw new ConflictException('The run record no longer exists');
      const rows = await tx.select().from(automationRunActions).where(and(
        eq(automationRunActions.tenantId, context.tenantId), eq(automationRunActions.runId, runId)))
        .orderBy(automationRunActions.position);
      await tx.update(automationRuns).set({
        status: 'RUNNING', attemptCount: sql`${automationRuns.attemptCount} + 1`,
        lastError: null, completedAt: null,
      }).where(and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, runId)));
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId: run.ruleId, ruleVersion: run.ruleVersion,
        actorId: context.userId, action: 'RUN_RETRIED', details: { runId },
      });
      const outcome = await this.executeActions(tx, { tenantId: context.tenantId, userId: grant.approvedBy }, {
        runId: run.id, appId, ruleId: run.ruleId, rootCausationId: run.rootCausationId,
        causationDepth: run.causationDepth, cfg, record: serializeRecord(recordRow),
        eventId: run.eventId,
        actionRows: cfg.actions.flatMap((action) => {
          const row = rows.find((entry) => entry.actionId === action.actionId);
          return row ? [{ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } }] : [];
        }),
        readableFieldIds: grant.readableFieldIds,
      });
      return { runId: run.id, ...outcome };
    });
  }

  manualRun(context: TenantContext, appId: string, ruleId: string, input: z.infer<typeof manualRunInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [rule] = await tx.select().from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
        eq(automationRules.id, ruleId), isNull(automationRules.archivedAt)));
      if (!rule) throw new NotFoundException('Automation rule not found');
      if (!rule.enabled || !rule.currentVersion) throw new ConflictException('Rule is not enabled');
      const version = await this.readVersion(tx, context, appId, ruleId, rule.currentVersion);
      const cfg = this.configOf(version);
      if (!cfg.trigger.allowManual) throw new BadRequestException('This rule does not allow manual runs');
      const identity = input.idempotencyKey ? `manual:${input.idempotencyKey}` : `manual:${randomUUID()}`;
      const [existing] = await tx.select().from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId),
        eq(automationRuns.triggerIdentity, identity)));
      if (existing) {
        const rows = await tx.select().from(automationRunActions).where(and(
          eq(automationRunActions.tenantId, context.tenantId), eq(automationRunActions.runId, existing.id)))
          .orderBy(automationRunActions.position);
        return { run: existing, actions: rows, deduplicated: true };
      }
      const [grant] = await tx.select().from(automationGrants).where(and(
        eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, ruleId),
        eq(automationGrants.ruleVersion, rule.currentVersion)));
      if (!grant || grant.revokedAt) throw new ConflictException('The automation grant is not active');
      if (!await this.grantCoversExecution(tx, context.tenantId, appId, cfg, grant)) {
        throw new ConflictException('The automation grant does not cover this rule version');
      }
      const [recordRow] = await tx.select().from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, appId), eq(records.id, input.recordId),
        isNull(records.deletedAt)));
      if (!recordRow) throw new NotFoundException('Record not found');
      const runId = randomUUID();
      // P3-C C-1: a concurrent manual trigger carrying the same
      // idempotency key can pass the pre-check above and collide on the
      // run unique constraint. That collision is a replay, not an error:
      // insert with ON CONFLICT DO NOTHING and return the existing run.
      const [run] = await tx.insert(automationRuns).values({
        id: runId, tenantId: context.tenantId, appId, ruleId, ruleVersion: rule.currentVersion,
        eventId: null, triggerIdentity: identity,
        idempotencyKey: `${identity}:${ruleId}:${rule.currentVersion}`,
        recordId: input.recordId, rootCausationId: runId, parentRunId: null, causationDepth: 1,
        originRuleId: ruleId, originActionId: null, status: 'RUNNING',
        startedAt: new Date().toISOString(),
      }).onConflictDoNothing().returning();
      if (!run) {
        const [winner] = await tx.select().from(automationRuns).where(and(
          eq(automationRuns.tenantId, context.tenantId),
          eq(automationRuns.idempotencyKey, `${identity}:${ruleId}:${rule.currentVersion}`)));
        if (!winner) throw new ConflictException('Manual run collided with an existing run that could not be read back');
        const winnerActions = await tx.select().from(automationRunActions).where(and(
          eq(automationRunActions.tenantId, context.tenantId), eq(automationRunActions.runId, winner.id)))
          .orderBy(automationRunActions.position);
        return { run: winner, actions: winnerActions, deduplicated: true };
      }
      const actionRows: { action: AutomationRuleConfig['actions'][number];
        row: { actionId: string; idempotencyKey: string } }[] = [];
      for (const [position, action] of cfg.actions.entries()) {
        const [row] = await tx.insert(automationRunActions).values({
          tenantId: context.tenantId, appId, runId, actionId: action.actionId, position,
          status: 'PENDING', idempotencyKey: `${identity}:${action.actionId}`,
        }).returning();
        actionRows.push({ action, row: { actionId: row.actionId, idempotencyKey: row.idempotencyKey } });
      }
      await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId, ruleVersion: rule.currentVersion,
        actorId: context.userId, action: 'MANUAL_RUN', details: { runId, recordId: input.recordId },
      });
      await this.executeActions(tx, { tenantId: context.tenantId, userId: grant.approvedBy }, {
        runId, appId, ruleId, rootCausationId: runId, causationDepth: 1, cfg,
        record: serializeRecord(recordRow), eventId: null, actionRows,
        readableFieldIds: grant.readableFieldIds,
      });
      const [finalRun] = await tx.select().from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.id, runId)));
      const finalActions = await tx.select().from(automationRunActions).where(and(
        eq(automationRunActions.tenantId, context.tenantId), eq(automationRunActions.runId, runId)))
        .orderBy(automationRunActions.position);
      return { run: finalRun, actions: finalActions, deduplicated: false };
    });
  }


  // ---------------------------------------------------------------------
  // P3-D wave 1: Webhook endpoints, delivery enqueue and the worker-side
  // delivery engine (A-5). The run action only enqueues a durable
  // delivery (frozen payload built from the event-time record snapshot);
  // HTTP happens here, driven by the worker, never inside the run
  // transaction. Action SUCCEEDED therefore means "delivery durably
  // queued"; the delivery row is the source of truth for the HTTP
  // outcome (see P3-REPORT, P3-D wave 1).
  // ---------------------------------------------------------------------

  private webhookResolver(): WebhookResolver {
    return this.webhookDeps.resolver ?? defaultWebhookResolver;
  }

  private webhookTransport(): WebhookTransport {
    return this.webhookDeps.transport ?? defaultWebhookTransport;
  }

  private endpointView(row: typeof automationWebhookEndpoints.$inferSelect) {
    return {
      id: row.id, name: row.name, url: row.url, policy: row.policy,
      keyVersion: row.keyVersion, previousKeyVersion: row.previousKeyVersion,
      rotatedAt: row.rotatedAt, secretSet: !row.credentialPending && row.secretEnc.length > 0,
      credentialPending: row.credentialPending,
      validated: row.validatedUrlHash !== null && row.validatedUrlHash === webhookUrlHash(row.url),
      validatedAt: row.validatedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  listWebhookEndpoints(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const rows = await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.appId, appId),
      )).orderBy(automationWebhookEndpoints.createdAt);
      return rows.map((row) => this.endpointView(row));
    });
  }

  createWebhookEndpoint(context: TenantContext, appId: string, input: z.infer<typeof webhookEndpointInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const resolved = await resolvePublicIps(input.url, this.webhookResolver());
      if ('error' in resolved) throw new BadRequestException({ code: resolved.error.code, message: resolved.error.message });
      const [row] = await tx.insert(automationWebhookEndpoints).values({
        tenantId: context.tenantId, appId, name: input.name, url: input.url, policy: input.policy,
        secretEnc: encryptWebhookSecret(input.secret), keyVersion: 1,
        validatedUrlHash: webhookUrlHash(input.url), validatedAt: new Date().toISOString(),
        createdBy: context.userId,
      }).returning();
      return this.endpointView(row);
    });
  }

  updateWebhookEndpoint(context: TenantContext, appId: string, endpointId: string,
    input: z.infer<typeof webhookEndpointUpdateInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [existing] = await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.appId, appId), eq(automationWebhookEndpoints.id, endpointId)));
      if (!existing) throw new NotFoundException('Webhook endpoint not found');
      const patch: Partial<typeof automationWebhookEndpoints.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (input.name !== undefined) patch.name = input.name;
      if (input.policy !== undefined) patch.policy = input.policy;
      if (input.url !== undefined && input.url !== existing.url) {
        // Structural safety is enforced at save time; the DNS/IP gate is
        // re-run by validate + by every delivery attempt. Changing the
        // URL clears validation: nothing may be delivered until an
        // administrator re-validates the endpoint.
        const safety = checkWebhookUrl(input.url);
        if (!safety.ok) throw new BadRequestException({ code: safety.code, message: safety.message });
        patch.url = input.url;
        patch.validatedUrlHash = null;
        patch.validatedAt = null;
      }
      const [row] = await tx.update(automationWebhookEndpoints).set(patch).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.id, endpointId))).returning();
      return this.endpointView(row);
    });
  }

  validateWebhookEndpoint(context: TenantContext, appId: string, endpointId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [existing] = await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.appId, appId), eq(automationWebhookEndpoints.id, endpointId)));
      if (!existing) throw new NotFoundException('Webhook endpoint not found');
      const resolved = await resolvePublicIps(existing.url, this.webhookResolver());
      if ('error' in resolved) throw new BadRequestException({ code: resolved.error.code, message: resolved.error.message });
      const [row] = await tx.update(automationWebhookEndpoints).set({
        validatedUrlHash: webhookUrlHash(existing.url), validatedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }).where(and(eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.id, endpointId))).returning();
      return { ...this.endpointView(row), resolvedAddresses: resolved.ips.length };
    });
  }

  rotateWebhookEndpointSecret(context: TenantContext, appId: string, endpointId: string,
    input: z.infer<typeof webhookSecretInput>) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [existing] = await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.appId, appId), eq(automationWebhookEndpoints.id, endpointId)));
      if (!existing) throw new NotFoundException('Webhook endpoint not found');
      // Rotation keeps the outgoing key as "previous" so receivers can
      // verify in-flight deliveries during the rotation window. New
      // attempts always sign with the current key; each attempt row
      // records the key version it used, so historical verification
      // stays exact.
      const [row] = await tx.update(automationWebhookEndpoints).set({
        // A placeholder endpoint (M1 import) has no outgoing key: the
        // supplied secret becomes key version 1 with no previous key.
        previousSecretEnc: existing.credentialPending ? null : existing.secretEnc,
        previousKeyVersion: existing.credentialPending ? null : existing.keyVersion,
        secretEnc: encryptWebhookSecret(input.secret), credentialPending: false,
        keyVersion: existing.credentialPending ? existing.keyVersion : existing.keyVersion + 1,
        rotatedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }).where(and(eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.id, endpointId))).returning();
      return this.endpointView(row);
    });
  }

  private async executeWebhook(tx: TenantTransaction, delegated: TenantContext, args: {
    appId: string; ruleId: string; runId: string;
    action: AutomationRuleConfig['actions'][number]; record: RecordResponse;
    eventId: string | null; idempotencyKey: string; readableFieldIds: string[];
  }) {
    const endpointId = args.action.webhook?.endpointId;
    if (!endpointId) throw codedError('WEBHOOK_ENDPOINT_NOT_CONFIGURED', 'Webhook action has no endpoint configured');
    const [endpoint] = await tx.select().from(automationWebhookEndpoints).where(and(
      eq(automationWebhookEndpoints.tenantId, delegated.tenantId),
      eq(automationWebhookEndpoints.appId, args.appId), eq(automationWebhookEndpoints.id, endpointId)));
    if (!endpoint) throw codedError('WEBHOOK_ENDPOINT_NOT_FOUND', 'Webhook endpoint not found: ' + endpointId);
    if (endpoint.credentialPending) {
      throw codedError('WEBHOOK_CREDENTIAL_REQUIRED',
        'Webhook endpoint has no signing secret yet (imported placeholder); supply the secret before it can deliver');
    }
    const [run] = await tx.select({ ruleVersion: automationRuns.ruleVersion }).from(automationRuns)
      .where(and(eq(automationRuns.tenantId, delegated.tenantId), eq(automationRuns.id, args.runId)));
    // Frozen payload: built ONLY from the event-time record snapshot the
    // run already carries (readable fields only). Delivery never re-reads
    // live business values.
    const snapshot: Record<string, unknown> = {};
    for (const fieldId of args.readableFieldIds) {
      if (Object.hasOwn(args.record.data, fieldId)) snapshot[fieldId] = args.record.data[fieldId];
    }
    const deliveryId = randomUUID();
    const payload: Record<string, unknown> = {
      deliveryId, eventId: args.eventId, ruleId: args.ruleId,
      ruleVersion: run?.ruleVersion ?? null, runId: args.runId, actionId: args.action.actionId,
      recordId: args.record.id, record: snapshot, occurredAt: new Date().toISOString(),
    };
    const body = JSON.stringify(payload);
    const payloadHash = hashPayload(body);
    const [delivery] = await tx.insert(automationWebhookDeliveries).values({
      tenantId: delegated.tenantId, appId: args.appId, runId: args.runId, actionId: args.action.actionId,
      deliveryId, endpointId: endpoint.id, endpointUrl: endpoint.url, policy: endpoint.policy,
      requestSummary: { urlHost: new URL(endpoint.url).host, payloadHash, payloadBytes: Buffer.byteLength(body) },
      signatureVersion: 'v1', keyVersion: endpoint.keyVersion, payload, payloadHash,
      status: 'PENDING', nextAttemptAt: new Date().toISOString(),
    }).onConflictDoNothing().returning();
    if (!delivery) {
      const [existing] = await tx.select({ deliveryId: automationWebhookDeliveries.deliveryId })
        .from(automationWebhookDeliveries).where(and(
          eq(automationWebhookDeliveries.tenantId, delegated.tenantId),
          eq(automationWebhookDeliveries.runId, args.runId),
          eq(automationWebhookDeliveries.actionId, args.action.actionId)));
      if (!existing) throw codedError('WEBHOOK_DELIVERY_LOST', 'Webhook delivery could not be created or read back');
      return { resultRef: `webhook-delivery:${existing.deliveryId}` };
    }
    return { resultRef: `webhook-delivery:${deliveryId}` };
  }

  listWebhookDeliveries(context: TenantContext, appId: string,
    query: { status?: string; limit: number; offset: number }) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const where = and(eq(automationWebhookDeliveries.tenantId, context.tenantId),
        eq(automationWebhookDeliveries.appId, appId),
        query.status ? eq(automationWebhookDeliveries.status, query.status) : undefined);
      const items = await tx.select({
        id: automationWebhookDeliveries.id, deliveryId: automationWebhookDeliveries.deliveryId,
        runId: automationWebhookDeliveries.runId, actionId: automationWebhookDeliveries.actionId,
        endpointId: automationWebhookDeliveries.endpointId, endpointUrl: automationWebhookDeliveries.endpointUrl,
        policy: automationWebhookDeliveries.policy, status: automationWebhookDeliveries.status,
        attempts: automationWebhookDeliveries.attempts, nextAttemptAt: automationWebhookDeliveries.nextAttemptAt,
        responseStatus: automationWebhookDeliveries.responseStatus, errorType: automationWebhookDeliveries.errorType,
        keyVersion: automationWebhookDeliveries.keyVersion, payloadHash: automationWebhookDeliveries.payloadHash,
        createdAt: automationWebhookDeliveries.createdAt, updatedAt: automationWebhookDeliveries.updatedAt,
      }).from(automationWebhookDeliveries).where(where)
        .orderBy(sql`${automationWebhookDeliveries.createdAt} DESC, ${automationWebhookDeliveries.id} DESC`)
        .limit(query.limit).offset(query.offset);
      const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` })
        .from(automationWebhookDeliveries).where(where);
      const attempts = items.length ? await tx.select().from(automationWebhookAttempts).where(and(
        eq(automationWebhookAttempts.tenantId, context.tenantId),
        inArray(automationWebhookAttempts.deliveryRowId, items.map((item) => item.id)),
      )).orderBy(automationWebhookAttempts.attemptNumber) : [];
      return { items, attempts, total };
    });
  }

  resendWebhookDelivery(context: TenantContext, appId: string, deliveryRowId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [delivery] = await tx.select().from(automationWebhookDeliveries).where(and(
        eq(automationWebhookDeliveries.tenantId, context.tenantId),
        eq(automationWebhookDeliveries.appId, appId), eq(automationWebhookDeliveries.id, deliveryRowId)));
      if (!delivery) throw new NotFoundException('Webhook delivery not found');
      if (delivery.status !== 'MANUAL_REVIEW_REQUIRED') {
        throw new ConflictException('Only deliveries awaiting manual review can be resent');
      }
      // Manual resend reuses the SAME delivery identity and appends a new
      // attempt; it never creates a second delivery for the action.
      await tx.update(automationWebhookDeliveries).set({
        status: 'PENDING', nextAttemptAt: new Date().toISOString(), claimToken: null, claimedAt: null,
        errorType: null, updatedAt: new Date().toISOString(),
      }).where(and(eq(automationWebhookDeliveries.tenantId, context.tenantId),
        eq(automationWebhookDeliveries.id, deliveryRowId)));
      const [run] = await tx.select({ ruleId: automationRuns.ruleId, ruleVersion: automationRuns.ruleVersion })
        .from(automationRuns).where(and(eq(automationRuns.tenantId, context.tenantId),
          eq(automationRuns.id, delivery.runId)));
      if (run) await tx.insert(automationAuditEvents).values({
        tenantId: context.tenantId, appId, ruleId: run.ruleId, ruleVersion: run.ruleVersion,
        actorId: context.userId, action: 'WEBHOOK_DELIVERY_RESEND',
        details: { deliveryId: delivery.deliveryId, deliveryRowId, attemptsBefore: delivery.attempts },
      });
      return { resent: true, deliveryId: delivery.deliveryId, status: 'PENDING' };
    });
  }

  async processWebhookDeliveries(context: TenantContext, options: { now?: Date; limit?: number } = {}) {
    const now = options.now ?? new Date();
    const limit = options.limit ?? 50;
    const leaseCutoff = new Date(now.getTime() - WEBHOOK_CLAIM_LEASE_MS);
    const claimed = await withTenantTransaction(context, async (tx) => {
      const due = await tx.execute(sql`
        SELECT id FROM automation_webhook_deliveries
        WHERE tenant_id = ${context.tenantId}
          AND status IN ('PENDING','RETRY_SCHEDULED','DELIVERY_UNCERTAIN')
          AND (next_attempt_at IS NULL OR next_attempt_at <= ${now.toISOString()})
          AND (claimed_at IS NULL OR claimed_at <= ${leaseCutoff.toISOString()})
        ORDER BY next_attempt_at NULLS FIRST, created_at
        LIMIT ${limit}
      `);
      const claimedRows: { id: string; claimToken: string }[] = [];
      for (const row of due.rows as { id: string }[]) {
        const claimToken = randomUUID();
        const updated = await tx.execute(sql`
          UPDATE automation_webhook_deliveries
          SET claim_token = ${claimToken}, claimed_at = ${now.toISOString()}, updated_at = ${now.toISOString()}
          WHERE tenant_id = ${context.tenantId} AND id = ${row.id}
            AND (claimed_at IS NULL OR claimed_at <= ${leaseCutoff.toISOString()})
          RETURNING id
        `);
        if (updated.rows.length) claimedRows.push({ id: row.id, claimToken });
      }
      return claimedRows;
    });
    const summary = { claimed: claimed.length, attempted: 0, succeeded: 0, retryScheduled: 0,
      uncertain: 0, manualReview: 0, permanentFailed: 0 };
    for (const entry of claimed) {
      const outcome = await this.attemptWebhookDelivery(context, entry.id, entry.claimToken, now);
      summary.attempted++;
      if (outcome === 'SUCCEEDED') summary.succeeded++;
      else if (outcome === 'RETRY_SCHEDULED') summary.retryScheduled++;
      else if (outcome === 'DELIVERY_UNCERTAIN') summary.uncertain++;
      else if (outcome === 'MANUAL_REVIEW_REQUIRED') summary.manualReview++;
      else if (outcome === 'PERMANENT_FAILED') summary.permanentFailed++;
    }
    return summary;
  }

  private async attemptWebhookDelivery(context: TenantContext, deliveryRowId: string,
    claimToken: string, now: Date): Promise<string> {
    const loaded = await withTenantTransaction(context, async (tx) => {
      const [delivery] = await tx.select().from(automationWebhookDeliveries).where(and(
        eq(automationWebhookDeliveries.tenantId, context.tenantId),
        eq(automationWebhookDeliveries.id, deliveryRowId),
        eq(automationWebhookDeliveries.claimToken, claimToken)));
      if (!delivery) return null;
      const [endpoint] = delivery.endpointId ? await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.id, delivery.endpointId))) : [undefined];
      return { delivery, endpoint };
    });
    if (!loaded) return 'SKIPPED';
    const { delivery, endpoint } = loaded;
    const policy = (delivery.policy ?? endpoint?.policy ?? 'AUTO_RETRY_AT_LEAST_ONCE') as WebhookPolicy;
    const attemptNumber = delivery.attempts + 1;

    const finalize = async (record: {
      outcome: 'SUCCEEDED' | 'RETRYABLE_FAILURE' | 'UNCERTAIN' | 'PERMANENT_FAILURE' | 'BLOCKED';
      errorType: string; httpStatus?: number; keyVersion?: number; pinnedIp?: string;
      response?: { summary: string; bytes: number; sha256: string }; retryAfterMs?: number | null;
    }): Promise<string> => {
      let status: string;
      let nextAttemptAt: Date | null = null;
      let errorType: string | null = record.errorType === 'NONE' ? null : record.errorType;
      if (record.outcome === 'SUCCEEDED') status = 'SUCCEEDED';
      else if (record.outcome === 'PERMANENT_FAILURE' || record.outcome === 'BLOCKED') status = 'PERMANENT_FAILED';
      else if (policy === 'MANUAL_ON_UNCERTAIN') status = 'MANUAL_REVIEW_REQUIRED';
      else if (attemptNumber >= WEBHOOK_MAX_ATTEMPTS) {
        // Budget exhausted: an uncertain outcome can never be declared
        // failed (the receiver may have processed it) -- it goes to a
        // human. A definite failure is terminal.
        status = record.outcome === 'UNCERTAIN' ? 'MANUAL_REVIEW_REQUIRED' : 'PERMANENT_FAILED';
        if (record.outcome !== 'UNCERTAIN') errorType = 'RETRY_BUDGET_EXHAUSTED:' + record.errorType;
      } else {
        status = record.outcome === 'UNCERTAIN' ? 'DELIVERY_UNCERTAIN' : 'RETRY_SCHEDULED';
        const delay = webhookRetryDelayMs(attemptNumber, record.retryAfterMs ?? null,
          this.webhookDeps.random ?? Math.random);
        nextAttemptAt = new Date(now.getTime() + delay);
      }
      await withTenantTransaction(context, async (tx) => {
        await tx.insert(automationWebhookAttempts).values({
          tenantId: context.tenantId, appId: delivery.appId, deliveryRowId: delivery.id,
          deliveryId: delivery.deliveryId, attemptNumber, keyVersion: record.keyVersion ?? null,
          outcome: record.outcome, httpStatus: record.httpStatus ?? null,
          errorType: record.errorType === 'NONE' ? null : record.errorType,
          responseSummary: record.response?.summary ?? null,
          responseBytes: record.response?.bytes ?? null, responseHash: record.response?.sha256 ?? null,
          pinnedIp: record.pinnedIp ?? null, startedAt: now.toISOString(), completedAt: new Date().toISOString(),
        });
        await tx.update(automationWebhookDeliveries).set({
          attempts: attemptNumber, status, errorType, nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
          responseStatus: record.httpStatus ?? delivery.responseStatus,
          keyVersion: record.keyVersion ?? delivery.keyVersion,
          claimToken: null, claimedAt: null, updatedAt: new Date().toISOString(),
        }).where(and(eq(automationWebhookDeliveries.tenantId, context.tenantId),
          eq(automationWebhookDeliveries.id, delivery.id)));
      });
      return status;
    };

    if (!endpoint) {
      return finalize({ outcome: 'BLOCKED', errorType: 'ENDPOINT_NOT_FOUND' });
    }
    if (endpoint.credentialPending) {
      return finalize({ outcome: 'BLOCKED', errorType: 'WEBHOOK_CREDENTIAL_REQUIRED' });
    }
    if (!endpoint.validatedUrlHash || endpoint.validatedUrlHash !== webhookUrlHash(endpoint.url)) {
      return finalize({ outcome: 'BLOCKED', errorType: 'ENDPOINT_NOT_VALIDATED' });
    }
    const resolved = await resolvePublicIps(endpoint.url, this.webhookResolver());
    if ('error' in resolved) {
      const permanent = resolved.error.code !== 'WEBHOOK_DNS_FAILED';
      return finalize({
        outcome: permanent ? 'BLOCKED' : 'RETRYABLE_FAILURE', errorType: resolved.error.code,
      });
    }
    const pinnedIp = resolved.ips[0];
    let secret: string;
    try { secret = decryptWebhookSecret(endpoint.secretEnc); } catch (error) {
      // A missing encryption key (fail-fast, P3 closure C3) is reported
      // distinctly from a corrupted/unreadable ciphertext: both BLOCK
      // the delivery, neither ever falls back to a default key.
      const notConfigured = error instanceof Error && error.message.includes('WEBHOOK_SECRET_KEY_NOT_CONFIGURED');
      return finalize({ outcome: 'BLOCKED', errorType: notConfigured ? 'WEBHOOK_SECRET_KEY_NOT_CONFIGURED' : 'SECRET_UNREADABLE', pinnedIp });
    }
    const body = JSON.stringify(delivery.payload ?? {});
    if (Buffer.byteLength(body) > WEBHOOK_MAX_REQUEST_BYTES) {
      return finalize({ outcome: 'BLOCKED', errorType: 'PAYLOAD_TOO_LARGE', pinnedIp });
    }
    const eventId = String((delivery.payload as Record<string, unknown> | null)?.eventId ?? delivery.deliveryId);
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const signature = webhookSignature(secret, timestamp, eventId, body);
    const url = new URL(endpoint.url);
    const result = await this.webhookTransport()({
      url, pinnedIp, body, timeoutMs: WEBHOOK_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-Suzubase-Delivery-Id': delivery.deliveryId,
        'X-Suzubase-Event-Id': eventId,
        'X-Suzubase-Timestamp': timestamp,
        'X-Suzubase-Key-Version': String(endpoint.keyVersion),
        'X-Suzubase-Signature': 'v1=' + signature,
      },
    });
    const classification = classifyTransportResult(result, now);
    return finalize({
      outcome: classification.outcome, errorType: classification.errorType,
      httpStatus: result.type === 'response' ? result.status : undefined,
      keyVersion: endpoint.keyVersion, pinnedIp,
      response: result.type === 'response' ? summarizeResponse(result.bodyText) : undefined,
      retryAfterMs: classification.retryAfterMs,
    });
  }

  listRuns(context: TenantContext, appId: string,
    query: { ruleId?: string; status?: string; limit: number; offset: number }) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const where = and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId),
        query.ruleId ? eq(automationRuns.ruleId, query.ruleId) : undefined,
        query.status ? eq(automationRuns.status, query.status) : undefined);
      const items = await tx.select().from(automationRuns).where(where)
        .orderBy(sql`${automationRuns.startedAt} DESC, ${automationRuns.id} DESC`)
        .limit(query.limit).offset(query.offset);
      const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` }).from(automationRuns).where(where);
      return { items, total };
    });
  }

  getRun(context: TenantContext, appId: string, runId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const [run] = await tx.select().from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId), eq(automationRuns.id, runId)));
      if (!run) throw new NotFoundException('Automation run not found');
      const actions = await tx.select().from(automationRunActions).where(and(
        eq(automationRunActions.tenantId, context.tenantId), eq(automationRunActions.runId, runId)))
        .orderBy(automationRunActions.position);
      return { run, actions };
    });
  }

  listAudit(context: TenantContext, appId: string,
    query: { ruleId?: string; action?: string; limit: number; offset: number }) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const where = and(eq(automationAuditEvents.tenantId, context.tenantId), eq(automationAuditEvents.appId, appId),
        query.ruleId ? eq(automationAuditEvents.ruleId, query.ruleId) : undefined,
        query.action ? eq(automationAuditEvents.action, query.action) : undefined);
      const items = await tx.select().from(automationAuditEvents).where(where)
        .orderBy(sql`${automationAuditEvents.occurredAt} DESC, ${automationAuditEvents.id} DESC`)
        .limit(query.limit).offset(query.offset);
      const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` })
        .from(automationAuditEvents).where(where);
      return { items, total };
    });
  }

  runSummary(context: TenantContext, appId: string) {
    return withTenantTransaction(context, async (tx) => {
      await this.schema.managedApp(tx, context, appId);
      const rules = await tx.select({
        id: automationRules.id, name: automationRules.name, enabled: automationRules.enabled,
        authPausedAt: automationRules.authPausedAt,
      }).from(automationRules).where(and(
        eq(automationRules.tenantId, context.tenantId), eq(automationRules.appId, appId),
        isNull(automationRules.archivedAt)));
      const counts = await tx.select({
        ruleId: automationRuns.ruleId, status: automationRuns.status, total: sql<number>`count(*)::int`,
      }).from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId)))
        .groupBy(automationRuns.ruleId, automationRuns.status);
      const summaries = [];
      for (const rule of rules) {
        const byStatus = new Map(counts.filter((entry) => entry.ruleId === rule.id)
          .map((entry) => [entry.status, entry.total]));
        const skipped = [...byStatus.entries()]
          .filter(([status]) => status.startsWith('SKIPPED') || status === 'BLOCKED_CYCLE' ||
            status === 'CHAIN_PAUSED' || status === 'CHAIN_DEPTH_EXCEEDED')
          .reduce((sum, [, total]) => sum + total, 0);
        const [last] = await tx.select({
          status: automationRuns.status, startedAt: automationRuns.startedAt, lastError: automationRuns.lastError,
        }).from(automationRuns).where(and(
          eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId),
          eq(automationRuns.ruleId, rule.id)))
          .orderBy(sql`${automationRuns.startedAt} DESC, ${automationRuns.id} DESC`).limit(1);
        summaries.push({
          ruleId: rule.id, name: rule.name, enabled: rule.enabled, authPausedAt: rule.authPausedAt,
          succeeded: byStatus.get('SUCCEEDED') ?? 0, failed: byStatus.get('FAILED') ?? 0, skipped,
          lastStatus: last?.status ?? null, lastRunAt: last?.startedAt ?? null, lastError: last?.lastError ?? null,
        });
      }
      const [{ backlog }] = await tx.select({ backlog: sql<number>`count(*)::int` }).from(automationRuns)
        .where(and(eq(automationRuns.tenantId, context.tenantId), eq(automationRuns.appId, appId),
          inArray(automationRuns.status, ['QUEUED', 'RUNNING'])));
      const [{ unprocessedEvents }] = await tx.select({ unprocessedEvents: sql<number>`count(*)::int` })
        .from(outbox).where(and(eq(outbox.tenantId, context.tenantId), eq(outbox.appId, appId),
          isNull(outbox.automationProcessedAt)));
      // P3-C cadence: schedule backlog is part of the same E-6 summary --
      // active plans whose next due instant has passed, plus slots still
      // claimed (in flight or awaiting crash recovery).
      const [{ scheduleBacklog }] = await tx.select({ scheduleBacklog: sql<number>`count(*)::int` })
        .from(automationCadencePlans).where(and(
          eq(automationCadencePlans.tenantId, context.tenantId), eq(automationCadencePlans.appId, appId),
          eq(automationCadencePlans.status, 'ACTIVE'), sql`${automationCadencePlans.nextDueAt} <= clock_timestamp()`));
      const [{ scheduleInFlight }] = await tx.select({ scheduleInFlight: sql<number>`count(*)::int` })
        .from(automationCadenceSlots).where(and(
          eq(automationCadenceSlots.tenantId, context.tenantId), eq(automationCadenceSlots.appId, appId),
          eq(automationCadenceSlots.status, 'CLAIMED')));
      return { rules: summaries, backlog, unprocessedEvents, scheduleBacklog, scheduleInFlight };
    });
  }

  // Brief §5.4 / C4: hot run history is retained for 90 days. Terminal runs
  // older than that are pruned with their action rows, except runs still
  // referenced by a paused problem chain. Audit events are never pruned.
  // P3-C C-0: pruning itself is audited — one RUN_HISTORY_PRUNED row per
  // (app, rule, version) group, written with the caller's audit actor
  // (SYSTEM with actor_id NULL under the worker's maintenance context).
  // The problem-chain exclusion uses NOT EXISTS: a chain row whose
  // last_run_id is NULL must not silently disable all pruning the way
  // NOT IN did.
  async pruneRunHistory(context: TenantContext) {
    return withTenantTransaction(context, async (tx) => {
      const stale = await tx.select({
        id: automationRuns.id, appId: automationRuns.appId,
        ruleId: automationRuns.ruleId, ruleVersion: automationRuns.ruleVersion,
      }).from(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId),
        sql`${automationRuns.completedAt} < clock_timestamp() - interval '90 days'`,
        sql`${automationRuns.status} NOT IN ('QUEUED','RUNNING')`,
        sql`NOT EXISTS (SELECT 1 FROM automation_problem_chains pc
          WHERE pc.tenant_id = ${context.tenantId} AND pc.last_run_id = ${automationRuns.id})`,
      ));
      if (!stale.length) return { pruned: 0 };
      const ids = stale.map(({ id }) => id);
      await tx.delete(automationRunActions).where(and(
        eq(automationRunActions.tenantId, context.tenantId), inArray(automationRunActions.runId, ids)));
      await tx.delete(automationRuns).where(and(
        eq(automationRuns.tenantId, context.tenantId), inArray(automationRuns.id, ids)));
      const groups = new Map<string, { appId: string; ruleId: string; ruleVersion: number; prunedCount: number }>();
      for (const row of stale) {
        const key = `${row.appId}:${row.ruleId}:${row.ruleVersion}`;
        const group = groups.get(key) ?? { appId: row.appId, ruleId: row.ruleId, ruleVersion: row.ruleVersion, prunedCount: 0 };
        group.prunedCount++;
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        await tx.insert(automationAuditEvents).values({
          tenantId: context.tenantId, appId: group.appId, ruleId: group.ruleId,
          ruleVersion: group.ruleVersion, ...auditActor(context), action: 'RUN_HISTORY_PRUNED',
          details: { prunedCount: group.prunedCount, retentionDays: 90 },
        });
      }
      return { pruned: ids.length };
    });
  }

  private validateConfig(value: AutomationRuleConfig, definitions: FieldDefinition[]) {
    const byId = new Map(definitions.map((field) => [field.fieldId, field]));
    for (const id of fieldsFor(value)) if (!byId.has(id)) throw new BadRequestException('Rule references an unknown field: ' + id);
    if (value.trigger.fieldId && !byId.has(value.trigger.fieldId)) throw new BadRequestException('Unknown trigger field');
    for (const stage of [value.conditions.eventSnapshot, value.conditions.currentState]) {
      for (const group of stage.groups) for (const item of group.conditions) {
        const field = byId.get(item.fieldId)!;
        if (!supportedCondition(item, field)) throw new BadRequestException('Unsupported condition for field ' + item.fieldId);
        if (['contains_any', 'contains_all', 'in'].includes(item.operator) && !Array.isArray(item.value)) {
          throw new BadRequestException('Collection condition requires an array value');
        }
        if (!('value' in item) || item.value === undefined || item.value === null ||
          ['empty', 'nonempty'].includes(item.operator)) continue;
        if (['contains_any', 'contains_all'].includes(item.operator)) {
          if (multiOptionFieldTypes.has(field.type)) {
            const normalized = normalizeValue(field.type, JSON.stringify(item.value), field.options);
            item.value = normalized === undefined ? undefined : JSON.parse(normalized);
          }
          if (item.value === undefined) throw new BadRequestException('Invalid normalized collection condition');
        } else if (item.operator === 'in') {
          const normalized = (item.value as unknown[]).map((value) =>
            normalizeValue(field.type, String(value), field.options));
          if (normalized.some((value) => value === undefined)) throw new BadRequestException('Invalid normalized collection condition');
          item.value = normalized;
        } else if (item.operator === 'contains' && multiOptionFieldTypes.has(field.type)) {
          const normalized = normalizeValue(field.type, JSON.stringify([item.value]), field.options);
          if (normalized === undefined) throw new BadRequestException('Invalid normalized condition value');
          item.value = JSON.parse(normalized)[0];
        } else {
          const normalized = normalizeValue(field.type, String(item.value), field.options);
          if (normalized === undefined) throw new BadRequestException('Invalid normalized condition value');
          item.value = normalized;
        }
      }
    }
    if (value.trigger.fieldId) {
      const field = byId.get(value.trigger.fieldId)!;
      for (const key of ['oldValue', 'newValue'] as const) {
        if (key in value.trigger && value.trigger[key] !== undefined) {
          const normalized = normalizeValue(field.type, String(value.trigger[key]), field.options);
          if (normalized === undefined) throw new BadRequestException('Invalid normalized trigger value');
          value.trigger[key] = normalized;
        }
      }
    }
    for (const action of value.actions) {
      if (action.type === 'NOTIFY' && action.notify) {
        const field = action.notify.recipientFieldId ? byId.get(action.notify.recipientFieldId) : undefined;
        if (action.notify.recipientFieldId && (!field || field.type !== 'user')) {
          throw new BadRequestException('Notification recipient field must be a user field');
        }
        for (const id of [...templateFieldIds(action.notify.title), ...templateFieldIds(action.notify.body)]) {
          if (!byId.has(id)) throw new BadRequestException('Notification template references an unknown field: ' + id);
        }
      }
      if (action.type.startsWith('CONNECTOR_') && action.connector) {
        for (const id of [...templateFieldIds(action.connector.message),
          ...templateFieldIds(action.connector.subject), ...templateFieldIds(action.connector.body),
          ...templateFieldIds(action.connector.folderName)]) {
          if (!byId.has(id)) throw new BadRequestException('Connector template references an unknown field: ' + id);
        }
        for (const field of action.connector.itemFields ?? []) {
          if (field.mode === 'source' && !byId.has(field.sourceFieldId!)) {
            throw new BadRequestException('SharePoint append-item source field is unknown: ' + field.sourceFieldId);
          }
        }
      }
      if (action.type === 'UPDATE_FIELDS') {
        for (const update of action.updates ?? []) {
          const field = byId.get(update.fieldId);
          if (!field) throw new BadRequestException('Update references an unknown field: ' + update.fieldId);
          if (field.autoNumber || ['calculation', 'table'].includes(field.type)) {
            throw new BadRequestException('Field cannot be updated by automation: ' + update.fieldId);
          }
          if (update.mode === 'increment' || update.mode === 'decrement') {
            if (field.type !== 'number') throw new BadRequestException('Increment/decrement requires a number field: ' + update.fieldId);
            if (update.value === undefined || update.value === null || Number.isNaN(Number(update.value))) {
              throw new BadRequestException('Increment/decrement requires a numeric value');
            }
          }
          if (update.mode === 'copy') {
            const source = byId.get(update.sourceFieldId!);
            if (!source) throw new BadRequestException('Copy source field is unknown: ' + update.sourceFieldId);
            if (source.type !== field.type) throw new BadRequestException('Copy source and target field types must match');
          }
          if (update.mode === 'set' && update.value !== undefined && update.value !== null) {
            const raw = typeof update.value === 'string' ? update.value
              : typeof update.value === 'object' ? JSON.stringify(update.value) : String(update.value);
            if (normalizeValue(field.type, raw, field.options) === undefined) {
              throw new BadRequestException('Invalid value for field: ' + update.fieldId);
            }
          }
        }
      }
      if (action.type === 'CREATE_RECORD') {
        for (const mapping of action.mappings ?? []) {
          if (mapping.mode === 'source' && !byId.has(mapping.sourceFieldId!)) {
            throw new BadRequestException('Mapping source field is unknown: ' + mapping.sourceFieldId);
          }
        }
      }
    }
  }

  private async validateVersion(tx: TenantTransaction, context: TenantContext, appId: string, version: typeof automationRuleVersions.$inferSelect) {
    const findings: { code: string; severity: 'BLOCKING' | 'WARNING'; fieldId?: string; targetAppId?: string }[] = [];
    const cfg = this.configOf(version);
    const { fields: definitions, access } = await this.schema.access(tx, context, appId, 'view');
    for (const id of fieldsFor(cfg)) if (!definitions.some((field) => field.fieldId === id)) {
      findings.push({ code: 'FIELD_UNAVAILABLE', severity: 'BLOCKING', fieldId: id });
    } else if (!this.authorization.fieldDecision(access, id, 'view').allowed) {
      findings.push({ code: 'FIELD_NOT_READABLE', severity: 'BLOCKING', fieldId: id });
    }
    for (const action of cfg.actions) {
      if (!action.targetAppId) continue;
      try {
        const { fields: targetFields, access: targetAccess } =
          await this.schema.access(tx, context, action.targetAppId, 'edit');
        for (const id of action.targetFieldIds ?? []) if (!targetFields.some((field) => field.fieldId === id)) {
          findings.push({ code: 'TARGET_FIELD_UNAVAILABLE', severity: 'BLOCKING', fieldId: id, targetAppId: action.targetAppId });
        } else if (!this.authorization.fieldDecision(targetAccess, id, 'edit').allowed) {
          findings.push({ code: 'TARGET_FIELD_NOT_WRITABLE', severity: 'BLOCKING', fieldId: id, targetAppId: action.targetAppId });
        }
        if (action.type === 'CREATE_RECORD') {
          for (const mapping of action.mappings ?? []) {
            if (mapping.mode !== 'constant' || mapping.value === undefined || mapping.value === null) continue;
            const targetField = targetFields.find((field) => field.fieldId === mapping.targetFieldId);
            if (!targetField) {
              findings.push({ code: 'TARGET_FIELD_UNAVAILABLE', severity: 'BLOCKING', fieldId: mapping.targetFieldId, targetAppId: action.targetAppId });
              continue;
            }
            const raw = typeof mapping.value === 'string' ? mapping.value
              : typeof mapping.value === 'object' ? JSON.stringify(mapping.value) : String(mapping.value);
            if (normalizeValue(targetField.type, raw, targetField.options) === undefined) {
              findings.push({ code: 'TARGET_VALUE_INVALID', severity: 'BLOCKING', fieldId: mapping.targetFieldId, targetAppId: action.targetAppId });
            }
          }
        }
      } catch {
        findings.push({ code: 'TARGET_APP_UNAVAILABLE', severity: 'BLOCKING', targetAppId: action.targetAppId });
      }
    }
    // P3-C cadence: schedule configuration is re-validated at preflight
    // time (not only by the write-path schema), so a version stored
    // through any path cannot publish an illegal cadence, local time or
    // timezone.
    if (cfg.trigger.eventType === 'schedule.fixed') {
      const schedule = cfg.trigger.schedule;
      if (!schedule) findings.push({ code: 'SCHEDULE_CONFIG_MISSING', severity: 'BLOCKING' });
      else {
        if (!['daily', 'weekly', 'monthly'].includes(schedule.cadence)) {
          findings.push({ code: 'SCHEDULE_CADENCE_INVALID', severity: 'BLOCKING' });
        }
        if (!isValidLocalTime(schedule.localTime ?? '')) {
          findings.push({ code: 'SCHEDULE_LOCAL_TIME_INVALID', severity: 'BLOCKING' });
        }
        if (!isValidTimezone(schedule.timezone ?? '')) {
          findings.push({ code: 'SCHEDULE_TIMEZONE_INVALID', severity: 'BLOCKING' });
        }
        if (schedule.cadence === 'weekly' &&
          (!schedule.weekdays?.length || schedule.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
            new Set(schedule.weekdays).size !== schedule.weekdays.length)) {
          findings.push({ code: 'SCHEDULE_WEEKDAYS_INVALID', severity: 'BLOCKING' });
        }
        if (schedule.cadence === 'monthly' &&
          (schedule.monthDay === undefined || !Number.isInteger(schedule.monthDay) || schedule.monthDay < 1 || schedule.monthDay > 31)) {
          findings.push({ code: 'SCHEDULE_MONTH_DAY_INVALID', severity: 'BLOCKING' });
        }
        if (schedule.missedRunPolicy !== undefined && !['skip', 'catch_up_latest'].includes(schedule.missedRunPolicy)) {
          findings.push({ code: 'SCHEDULE_MISSED_POLICY_INVALID', severity: 'BLOCKING' });
        }
      }
    } else if (cfg.trigger.schedule) {
      findings.push({ code: 'SCHEDULE_CONFIG_UNEXPECTED', severity: 'BLOCKING' });
    }
    // P3-C date-relative: same re-validation discipline as fixed cadence.
    if (cfg.trigger.eventType === 'schedule.dateRelative') {
      const relative = cfg.trigger.dateRelative;
      if (!relative) findings.push({ code: 'SCHEDULE_CONFIG_MISSING', severity: 'BLOCKING' });
      else {
        if (relative.source !== 'field' && relative.source !== 'createdAt') {
          findings.push({ code: 'SCHEDULE_DATE_SOURCE_INVALID', severity: 'BLOCKING' });
        }
        if (relative.source === 'field') {
          const field = definitions.find((entry) => entry.fieldId === relative.fieldId);
          if (!relative.fieldId) {
            findings.push({ code: 'SCHEDULE_DATE_FIELD_MISSING', severity: 'BLOCKING' });
          } else if (field && field.type !== 'date') {
            findings.push({ code: 'SCHEDULE_DATE_FIELD_TYPE_INVALID', severity: 'BLOCKING', fieldId: relative.fieldId });
          }
        }
        if (relative.source === 'createdAt' && relative.fieldId) {
          findings.push({ code: 'SCHEDULE_DATE_FIELD_UNEXPECTED', severity: 'BLOCKING' });
        }
        if (!Number.isInteger(relative.offsetDays) || relative.offsetDays < -3650 || relative.offsetDays > 3650) {
          findings.push({ code: 'SCHEDULE_OFFSET_INVALID', severity: 'BLOCKING' });
        }
        if (!isValidLocalTime(relative.localTime ?? '')) {
          findings.push({ code: 'SCHEDULE_LOCAL_TIME_INVALID', severity: 'BLOCKING' });
        }
        if (!isValidTimezone(relative.timezone ?? '')) {
          findings.push({ code: 'SCHEDULE_TIMEZONE_INVALID', severity: 'BLOCKING' });
        }
      }
    } else if (cfg.trigger.dateRelative) {
      findings.push({ code: 'SCHEDULE_CONFIG_UNEXPECTED', severity: 'BLOCKING' });
    }
    // P3-D wave 1: webhook endpoint safety is part of publish preflight.
    // An unsafe or unvalidated endpoint blocks publication.
    for (const action of cfg.actions) {
      if (action.type !== 'WEBHOOK') continue;
      const endpointId = action.webhook?.endpointId;
      if (!endpointId) {
        // A webhook action with no endpoint configured is the P3-B-era
        // fail-closed placeholder: it may publish (warning) and fails at
        // execution with WEBHOOK_ENDPOINT_NOT_CONFIGURED. A CONFIGURED
        // endpoint that is unsafe, unvalidated or missing blocks here.
        findings.push({ code: 'WEBHOOK_ENDPOINT_NOT_CONFIGURED', severity: 'WARNING' });
        continue;
      }
      const [endpoint] = await tx.select().from(automationWebhookEndpoints).where(and(
        eq(automationWebhookEndpoints.tenantId, context.tenantId),
        eq(automationWebhookEndpoints.appId, appId), eq(automationWebhookEndpoints.id, endpointId)));
      if (!endpoint) {
        findings.push({ code: 'WEBHOOK_ENDPOINT_NOT_FOUND', severity: 'BLOCKING' });
        continue;
      }
      if (endpoint.credentialPending) {
        // M1-imported placeholder: no signing secret exists yet, so the
        // endpoint cannot deliver. The message names the remedy.
        findings.push({ code: 'WEBHOOK_CREDENTIAL_REQUIRED', severity: 'BLOCKING' });
        continue;
      }
      const safety = checkWebhookUrl(endpoint.url);
      if (!safety.ok) {
        findings.push({ code: safety.code, severity: 'BLOCKING' });
        continue;
      }
      if (!endpoint.validatedUrlHash || endpoint.validatedUrlHash !== webhookUrlHash(endpoint.url)) {
        findings.push({ code: 'WEBHOOK_ENDPOINT_NOT_VALIDATED', severity: 'BLOCKING' });
        continue;
      }
      const resolved = await resolvePublicIps(endpoint.url, this.webhookResolver());
      if ('error' in resolved) findings.push({ code: resolved.error.code, severity: 'BLOCKING' });
    }
    // J5 wave 1: connector actions preflight against the connector
    // connections of the tenant, mirroring the webhook endpoint checks.
    // J5-3: the file-watch trigger's connection is checked the same way,
    // under its own finding codes so the operator can tell a broken
    // watch from a broken action.
    const checkConnection = async (connectionId: string, expectedService: string, prefix: string) => {
      const [connection] = await tx.select({
        id: connectorConnections.id, service: connectorConnections.service,
        status: connectorConnections.status,
      }).from(connectorConnections).where(and(
        eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, connectionId)));
      if (!connection) {
        findings.push({ code: `${prefix}_CONNECTION_NOT_FOUND`, severity: 'BLOCKING' });
        return;
      }
      if (connection.service !== expectedService) {
        findings.push({ code: `${prefix}_SERVICE_MISMATCH`, severity: 'BLOCKING' });
        return;
      }
      if (connection.status !== 'active') {
        findings.push({ code: `${prefix}_CONNECTION_NOT_ACTIVE`, severity: 'BLOCKING' });
      }
    };
    if (cfg.trigger.connectorFileWatch) {
      // J5-4: a file watch binds to a drive-owning service. A watch
      // naming a drive id watches a SharePoint site drive; without
      // one it watches the OneDrive account's own drive (J5-3 shape).
      const watchCfg = cfg.trigger.connectorFileWatch;
      const [watchConnection] = await tx.select({
        id: connectorConnections.id, service: connectorConnections.service,
        status: connectorConnections.status,
      }).from(connectorConnections).where(and(
        eq(connectorConnections.tenantId, context.tenantId),
        eq(connectorConnections.id, watchCfg.connectionId)));
      if (!watchConnection) {
        findings.push({ code: 'CONNECTOR_WATCH_CONNECTION_NOT_FOUND', severity: 'BLOCKING' });
      } else if (watchCfg.driveId && watchConnection.service !== 'sharepoint') {
        findings.push({ code: 'CONNECTOR_WATCH_SERVICE_MISMATCH', severity: 'BLOCKING' });
      } else if (!watchCfg.driveId && watchConnection.service !== 'onedrive') {
        findings.push({ code: 'CONNECTOR_WATCH_SERVICE_MISMATCH', severity: 'BLOCKING' });
      } else if (watchConnection.status !== 'active') {
        findings.push({ code: 'CONNECTOR_WATCH_CONNECTION_NOT_ACTIVE', severity: 'BLOCKING' });
      }
    }
    if (cfg.trigger.connectorExcelWatch) {
      await checkConnection(cfg.trigger.connectorExcelWatch.connectionId, 'excel', 'CONNECTOR_EXCEL_WATCH');
    }
    for (const action of cfg.actions) {
      if (!action.type.startsWith('CONNECTOR_')) continue;
      const connectionId = action.connector?.connectionId;
      if (!connectionId) {
        findings.push({ code: 'CONNECTOR_NOT_CONFIGURED', severity: 'WARNING' });
        continue;
      }
      const expectedService = action.type === 'CONNECTOR_TEAMS_POST' ? 'teams'
        : action.type.startsWith('CONNECTOR_ONEDRIVE_') ? 'onedrive'
          : action.type.startsWith('CONNECTOR_SHAREPOINT_') ? 'sharepoint'
          : action.type.startsWith('CONNECTOR_EXCEL_') ? 'excel' : 'outlook';
      await checkConnection(connectionId, expectedService, 'CONNECTOR');
    }
    const [grant] = await tx.select().from(automationGrants).where(and(
      eq(automationGrants.tenantId, context.tenantId), eq(automationGrants.ruleId, version.ruleId),
      eq(automationGrants.ruleVersion, version.version), isNull(automationGrants.revokedAt),
    ));
    if (!grant) findings.push({ code: 'GRANT_REQUIRED', severity: 'BLOCKING' });
    else {
      if (grant.sourceAppId !== appId) findings.push({ code: 'SOURCE_APP_MISMATCH', severity: 'BLOCKING' });
      for (const id of fieldsFor(cfg)) if (!grant.readableFieldIds.includes(id)) findings.push({ code: 'READ_GRANT_MISSING', severity: 'BLOCKING', fieldId: id });
      for (const action of cfg.actions) {
        if (!grant.allowedOperations.includes(action.type)) findings.push({ code: 'OPERATION_GRANT_MISSING', severity: 'BLOCKING' });
        if (action.targetAppId && !grant.targetAppIds.includes(action.targetAppId)) findings.push({ code: 'TARGET_GRANT_MISSING', severity: 'BLOCKING', targetAppId: action.targetAppId });
        for (const id of action.targetFieldIds ?? []) if (!grant.writableFieldIds.includes(id)) findings.push({ code: 'WRITE_GRANT_MISSING', severity: 'BLOCKING', fieldId: id });
      }
      for (const mapping of cfg.trigger.connectorFileWatch?.fileMappings ?? []) {
        if (!grant.writableFieldIds.includes(mapping.targetFieldId)) {
          findings.push({ code: 'WRITE_GRANT_MISSING', severity: 'BLOCKING', fieldId: mapping.targetFieldId });
        }
      }
      for (const mapping of cfg.trigger.connectorExcelWatch?.rowMappings ?? []) {
        if (!grant.writableFieldIds.includes(mapping.targetFieldId)) {
          findings.push({ code: 'WRITE_GRANT_MISSING', severity: 'BLOCKING', fieldId: mapping.targetFieldId });
        }
      }
    }
    return findings;
  }

  private async readVersion(tx: TenantTransaction, context: TenantContext, appId: string, ruleId: string, version: number) {
    const [row] = await tx.select().from(automationRuleVersions).where(and(
      eq(automationRuleVersions.tenantId, context.tenantId), eq(automationRuleVersions.appId, appId),
      eq(automationRuleVersions.ruleId, ruleId), eq(automationRuleVersions.version, version),
    ));
    if (!row) throw new NotFoundException('Unknown automation rule version');
    return row;
  }

  private configOf(version: typeof automationRuleVersions.$inferSelect): AutomationRuleConfig {
    const cfg = { schemaVersion: version.schemaVersion, trigger: version.trigger,
      conditions: version.conditions, actions: version.actions,
      ...(version.groupName ? { group: version.groupName } : {}) } as AutomationRuleConfig;
    // P3-B: the fields an action writes are part of its grant surface. When a
    // config omits targetFieldIds, derive them from the action parameters so
    // grant coverage checks can never pass vacuously.
    for (const action of cfg.actions) {
      if (action.type === 'UPDATE_FIELDS' && !action.targetFieldIds && action.updates) {
        action.targetFieldIds = [...new Set(action.updates.map(({ fieldId }) => fieldId))];
      }
      if (action.type === 'CREATE_RECORD' && !action.targetFieldIds && action.mappings) {
        action.targetFieldIds = [...new Set(action.mappings.map(({ targetFieldId }) => targetFieldId))];
      }
      if ((action.type === 'CONNECTOR_ONEDRIVE_DOWNLOAD' || action.type === 'CONNECTOR_SHAREPOINT_DOWNLOAD') &&
        !action.targetFieldIds && action.connector?.targetFieldId) {
        action.targetFieldIds = [action.connector.targetFieldId];
      }
    }
    return cfg;
  }
}

@ApiTags('automation')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('apps/:appId/automation')
export class AutomationController {
  constructor(private readonly automation: AutomationService) {}

  @Get('problem-chains')
  listPausedChains(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.automation.listPausedChains(context, parseInput(identifier, appId));
  }

  @Post('problem-chains/:rootCausationId/resume')
  resumePausedChain(@AuthenticatedTenant() context: TenantContext,
    @Param('appId') appId: string, @Param('rootCausationId') rootCausationId: string) {
    return this.automation.resumePausedChain(context, parseInput(identifier, appId),
      parseInput(identifier, rootCausationId));
  }

  @Get('webhook-endpoints')
  listWebhookEndpoints(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.automation.listWebhookEndpoints(context, parseInput(identifier, appId));
  }

  @Post('webhook-endpoints')
  createWebhookEndpoint(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Body() body: unknown) {
    return this.automation.createWebhookEndpoint(context, parseInput(identifier, appId),
      parseInput(webhookEndpointInput, body));
  }

  @Put('webhook-endpoints/:endpointId')
  updateWebhookEndpoint(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('endpointId') endpointId: string, @Body() body: unknown) {
    return this.automation.updateWebhookEndpoint(context, parseInput(identifier, appId),
      parseInput(identifier, endpointId), parseInput(webhookEndpointUpdateInput, body));
  }

  @Post('webhook-endpoints/:endpointId/validate')
  validateWebhookEndpoint(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('endpointId') endpointId: string) {
    return this.automation.validateWebhookEndpoint(context, parseInput(identifier, appId),
      parseInput(identifier, endpointId));
  }

  @Post('webhook-endpoints/:endpointId/rotate-secret')
  rotateWebhookEndpointSecret(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('endpointId') endpointId: string, @Body() body: unknown) {
    return this.automation.rotateWebhookEndpointSecret(context, parseInput(identifier, appId),
      parseInput(identifier, endpointId), parseInput(webhookSecretInput, body));
  }

  @Get('webhook-deliveries')
  listWebhookDeliveries(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Query('status') status?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.automation.listWebhookDeliveries(context, parseInput(identifier, appId), {
      status: status || undefined,
      limit: Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200),
      offset: Math.max(Number(offset ?? 0) || 0, 0),
    });
  }

  @Post('webhook-deliveries/:deliveryRowId/resend')
  resendWebhookDelivery(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('deliveryRowId') deliveryRowId: string) {
    return this.automation.resendWebhookDelivery(context, parseInput(identifier, appId),
      parseInput(identifier, deliveryRowId));
  }

  @Get('runs')
  listRuns(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Query('ruleId') ruleId?: string, @Query('status') status?: string,
    @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.automation.listRuns(context, parseInput(identifier, appId), {
      ruleId: ruleId ? parseInput(identifier, ruleId) : undefined,
      status: status || undefined,
      limit: Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200),
      offset: Math.max(Number(offset ?? 0) || 0, 0),
    });
  }

  @Get('runs/:runId')
  getRun(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('runId') runId: string) {
    return this.automation.getRun(context, parseInput(identifier, appId), parseInput(identifier, runId));
  }

  @Post('runs/:runId/retry')
  retryRun(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('runId') runId: string) {
    return this.automation.retryRun(context, parseInput(identifier, appId), parseInput(identifier, runId));
  }

  @Post('rules/:ruleId/manual-runs')
  manualRun(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.manualRun(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(automationHttp.manualRunInput, body));
  }

  @Get('audit')
  listAudit(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Query('ruleId') ruleId?: string, @Query('action') action?: string,
    @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.automation.listAudit(context, parseInput(identifier, appId), {
      ruleId: ruleId ? parseInput(identifier, ruleId) : undefined,
      action: action || undefined,
      limit: Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200),
      offset: Math.max(Number(offset ?? 0) || 0, 0),
    });
  }

  @Get('summary')
  runSummary(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.automation.runSummary(context, parseInput(identifier, appId));
  }

  @Get('rules')
  list(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string) {
    return this.automation.list(context, parseInput(identifier, appId));
  }

  @Post('rules')
  create(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Body() body: unknown) {
    return this.automation.create(context, parseInput(identifier, appId), parseInput(createRuleInput, body));
  }

  @Put('rules/:ruleId/draft')
  draft(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.saveDraft(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(draftInput, body));
  }

  @Post('rules/:ruleId/grants')
  grant(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.grant(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(grantInput, body));
  }

  @Post('rules/:ruleId/grants/:grantId/revoke')
  revoke(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Param('grantId') grantId: string) {
    return this.automation.revoke(context, parseInput(identifier, appId), parseInput(identifier, ruleId), parseInput(identifier, grantId));
  }

  @Post('rules/:ruleId/preflight')
  preflight(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.preflight(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(versionInput, body));
  }

  @Post('rules/:ruleId/dry-run')
  dryRun(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    const input = parseInput(versionInput.extend({ recordId: identifier }), body);
    return this.automation.dryRun(context, parseInput(identifier, appId), parseInput(identifier, ruleId), input);
  }

  @Post('rules/:ruleId/publish')
  publish(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.publish(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(versionInput, body));
  }

  @Post('rules/:ruleId/enable')
  enable(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string,
    @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.automation.enable(context, parseInput(identifier, appId), parseInput(identifier, ruleId),
      parseInput(enableInput, body));
  }

  @Delete('rules/:ruleId')
  archive(@AuthenticatedTenant() context: TenantContext, @Param('appId') appId: string, @Param('ruleId') ruleId: string) {
    return this.automation.archive(context, parseInput(identifier, appId), parseInput(identifier, ruleId));
  }
}
