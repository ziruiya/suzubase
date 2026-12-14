// J4 (X-O1 mail sharing, brief J4-CONSTRUCTION-BRIEF-20261213): the
// shared-inbox surface over mailboxes the tenant already owns
// elsewhere. Mail applications group one or more existing mail
// accounts; messages are pulled read-only over IMAP by the worker
// (mail-pull.ts), processed cooperatively on threads, answered through
// each account's own SMTP settings, and transferred into application
// records (record source 'mail').
//
// Boundary (brief section 1, 甲案): this module NEVER hosts mailboxes,
// never renders a Webmail product and never rents addresses -- those
// are SuzuMail's domain, and there is no sync and no interface between
// the two (docs/mail-sharing.md, closing item C16). The platform mail
// relay is never used as a sending identity here: every send leaves
// through the account's own SMTP server, and a failed send is recorded
// in mail_send_failures with the account id.
//
// Credentials: account passwords are stored only as gcm1 ciphertext
// (the platform credential channel shared with webhook secrets) and no
// API view ever returns them -- views expose only "configured" flags.
//
// Authorization: a per-application 4-level bitmask grant
// (view=1 / edit=2 / delete=4 / send=8), resolved from user grants and
// group grants; tenant administrators hold every level. Every service
// method enforces the level server-side; an application the caller
// cannot view answers 404 everywhere.
import {
  BadRequestException, Body, Controller, Delete, Get, Injectable, NotFoundException,
  Param, Patch, Post, Put, Query, StreamableFile, UseGuards, HttpException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  and, desc, eq, groupMembers, inArray, mailAccounts, mailApplicationGrants, mailApplications,
  mailFolders, mailItemDefs, mailMessages, mailMessageFiles, mailPullLogs, mailSettings,
  mailSignatures, mailSortRules, mailThreads, mailTransferConfigs, mailTransferLogs,
  mailSendFailures, memberGroups, notifications, records, sql, tenantMembers, users,
  withTenantTransaction,
  type MailAddress, type MailItemValue, type MailSortActions, type MailSortConditions,
  type MailTransferFieldMapping, type MailTransferTarget,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { RecordData } from '@suzubase/shared-types';
import { AppSchemaService } from './app-schema';
import { decryptWebhookSecret, encryptWebhookSecret } from './automation-webhook';
import { FeatureGateService } from './feature-gates';
import { FileService } from './files';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { tenantSmtpTransport } from './notification-worker';
import { RecordService } from './records';
import { localAttachmentStorage, mailAttachmentKey, mailRawKey } from './storage';
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

export const MAIL_GATE = 'j4-mail-sharing';
export const MAIL_LEVEL = { view: 1, edit: 2, delete: 4, send: 8 } as const;
export const BUILTIN_STATUSES = ['unprocessed', 'in_progress', 'waiting', 'completed'] as const;
const MAX_CSV_ROWS = 10_000;
const MAX_PULL_MESSAGE_BYTES = 100 * 1024 * 1024;
// Brief 2.1 / 2.3 frozen caps (P2-1): enforced twice -- a service-side
// count check (stable error code, friendly message) and a database
// trigger from migration 0121 as the race backstop. The trigger raises
// an exception whose message is exactly the same code, mapped back to
// the stable shape by asMailLimitError below.
export const MAIL_APPLICATION_LIMIT = 5;
export const MAIL_ACCOUNT_LIMIT = 5;
export const MAIL_ITEM_DEF_LIMIT = 20;
const MAIL_LIMIT_CODES = ['mail_application_limit', 'mail_account_limit', 'mail_item_def_limit'] as const;
type MailLimitCode = (typeof MAIL_LIMIT_CODES)[number];
const MAIL_LIMIT_MESSAGES: Record<MailLimitCode, string> = {
  mail_application_limit: `メールアプリの上限（${MAIL_APPLICATION_LIMIT}件）に達しています`,
  mail_account_limit: `メールアカウントの上限（${MAIL_ACCOUNT_LIMIT}件）に達しています`,
  mail_item_def_limit: `メール項目の上限（${MAIL_ITEM_DEF_LIMIT}件）に達しています`,
};

function mailLimitError(code: MailLimitCode): BadRequestException {
  return new BadRequestException({ code, message: MAIL_LIMIT_MESSAGES[code] });
}

/** Map a 0121 trigger rejection (however deeply drizzle wrapped it)
 * back to the stable limit error; anything else passes through. */
function asMailLimitError(error: unknown): BadRequestException | null {
  let text = '';
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      text += ` ${current.message}`;
      current = (current as { cause?: unknown }).cause;
    } else { text += ` ${String(current)}`; break; }
  }
  for (const code of MAIL_LIMIT_CODES) if (text.includes(code)) return mailLimitError(code);
  return null;
}

const id = identifier;
const address = z.strictObject({ address: z.string().min(3).max(320), name: z.string().max(200).optional() });
const addresses = z.array(address).max(50);
const encryption = z.enum(['ssl', 'starttls', 'plain']);

const applicationInput = z.strictObject({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  customStatuses: z.array(z.string().min(1).max(60)).max(20).default([]),
  htmlAllowed: z.boolean().default(true),
  attachmentsAllowed: z.boolean().default(true),
  keepAttachments: z.boolean().default(true),
});
const accountInput = z.strictObject({
  address: z.string().min(3).max(320),
  displayName: z.string().max(200).default(''),
  imapHost: z.string().min(1).max(255), imapPort: z.int().min(1).max(65535),
  imapEncryption: encryption.default('ssl'), imapAuthUser: z.string().min(1).max(320),
  smtpHost: z.string().min(1).max(255), smtpPort: z.int().min(1).max(65535),
  smtpEncryption: encryption.default('starttls'), smtpAuthUser: z.string().min(1).max(320),
  // Passwords are write-only: accepted on create/update, never read
  // back. smtpPassword omitted/null means "same as the IMAP password".
  imapPassword: z.string().min(1).max(1000).optional(),
  smtpPassword: z.string().min(1).max(1000).nullable().optional(),
});
const folderInput = z.strictObject({ name: z.string().min(1).max(120) });
const itemDefInput = z.strictObject({
  name: z.string().min(1).max(120),
  type: z.enum(['text', 'choice', 'member']),
  options: z.array(z.string().min(1).max(120)).max(100).default([]),
});
const sortClause = z.strictObject({
  field: z.enum(['from', 'to', 'subject', 'body']),
  op: z.enum(['contains', 'equals']),
  value: z.string().min(1).max(500),
});
const sortConditions = z.strictObject({
  match: z.enum(['all', 'any']),
  clauses: z.array(sortClause).min(1).max(10),
});
const sortActions = z.strictObject({
  folderId: id.optional(),
  status: z.string().min(1).max(60).optional(),
  assigneeUserId: id.nullable().optional(),
  itemValues: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).optional(),
});
const sortRuleInput = z.strictObject({
  conditions: sortConditions, actions: sortActions, enabled: z.boolean().default(true),
});
const grantInput = z.strictObject({
  subjectType: z.enum(['user', 'group']), subjectId: id, level: z.int().min(0).max(15),
});
const signatureInput = z.strictObject({ body: z.string().max(10_000) });
const settingsInput = z.strictObject({
  mailNotificationEnabled: z.boolean().optional(),
  trashRetentionDays: z.int().min(0).max(3650).optional(),
  storageCap: z.int().min(1).max(10_000_000).optional(),
  addressBookAppId: id.nullable().optional(),
  addressBookNameFieldId: z.string().max(120).nullable().optional(),
  addressBookEmailFieldId: z.string().max(120).nullable().optional(),
});
const threadPatchInput = z.strictObject({
  status: z.string().min(1).max(60).optional(),
  assigneeUserId: id.nullable().optional(),
  confirmerUserId: id.nullable().optional(),
  urgency: z.int().min(1).max(3).optional(),
  warningAt: z.string().max(40).nullable().optional(),
  memo: z.string().max(20_000).optional(),
  folderId: id.optional(),
  itemValues: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).optional(),
});
const bulkInput = z.strictObject({
  threadIds: z.array(id).min(1).max(500),
  status: z.string().min(1).max(60).optional(),
  assigneeUserId: id.nullable().optional(),
  folderId: id.optional(),
});
const composeInput = z.strictObject({
  accountId: id,
  to: addresses.min(1), cc: addresses.max(50).default([]),
  subject: z.string().max(1000).default(''),
  bodyText: z.string().max(200_000).default(''),
  bodyHtml: z.string().max(400_000).nullable().optional(),
  threadId: id.optional(),
  inReplyTo: z.string().max(1000).optional(),
  references: z.string().max(4000).optional(),
  attachmentFileIds: z.array(id).max(20).default([]),
});
const transferMappingEntry = z.strictObject({
  source: z.enum(['receivedAt', 'subject', 'from', 'to', 'cc', 'body', 'attachments', 'mailUrl']),
  targetFieldId: z.string().min(1).max(120),
});
const transferTarget = z.strictObject({
  appId: id, fieldMapping: z.array(transferMappingEntry).min(1).max(30),
});
const transferConfigInput = z.strictObject({
  targets: z.array(transferTarget).min(1).max(2),
  conditions: z.strictObject({ groups: z.array(sortConditions).min(1).max(2) }).nullable().default(null),
  enabled: z.boolean().default(true),
});
const manualTransferInput = z.strictObject({
  messageId: id, targets: z.array(transferTarget).min(1).max(2),
});
const threadListQuery = z.strictObject({
  folderId: id.optional(), accountId: id.optional(), status: z.string().max(60).optional(),
  // Brief 2.3 filter dimensions (P2-8): assignee / confirmer / urgency /
  // mail item value / period (on last activity) / message body text.
  assigneeUserId: id.optional(), confirmerUserId: id.optional(),
  urgency: z.coerce.number().int().min(1).max(3).optional(),
  itemDefId: id.optional(), itemValue: z.string().max(200).optional(),
  from: z.string().max(40).optional(), to: z.string().max(40).optional(),
  body: z.string().max(200).optional(),
  q: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
  after: id.optional(),
});
const pullLogQuery = z.strictObject({ accountId: id.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
const addressBookQuery = z.strictObject({ q: z.string().min(1).max(200) });
const recordMailQuery = z.strictObject({ appId: id });

const applicationView = z.object({
  id, name: z.string(), description: z.string(), sort: z.int(),
  customStatuses: z.array(z.string()), htmlAllowed: z.boolean(), attachmentsAllowed: z.boolean(),
  keepAttachments: z.boolean(), createdBy: id, level: z.int(),
  createdAt: z.string(), updatedAt: z.string(),
});
const accountView = z.object({
  id, applicationId: id, address: z.string(), displayName: z.string(),
  imapHost: z.string(), imapPort: z.int(), imapEncryption: encryption, imapAuthUser: z.string(),
  smtpHost: z.string(), smtpPort: z.int(), smtpEncryption: encryption, smtpAuthUser: z.string(),
  imapPasswordConfigured: z.boolean(), smtpPasswordConfigured: z.boolean(),
  lastUid: z.number(), lastPullAt: z.string().nullable(),
  lastPullStatus: z.string().nullable(), failStreak: z.int(),
  createdAt: z.string(), updatedAt: z.string(),
});
const folderView = z.object({
  id, applicationId: id, kind: z.enum(['system', 'custom']),
  systemKey: z.enum(['inbox', 'sent', 'drafts', 'trash']).nullable(),
  name: z.string(), sort: z.int(), threadCount: z.int(),
});
const itemDefView = z.object({
  id, applicationId: id, name: z.string(), type: z.enum(['text', 'choice', 'member']),
  options: z.array(z.string()), sort: z.int(),
});
const sortRuleView = z.object({
  id, applicationId: id, conditions: sortConditions, actions: sortActions,
  enabled: z.boolean(), sort: z.int(), createdBy: id,
});
const grantView = z.object({
  id, applicationId: id, subjectType: z.enum(['user', 'group']), subjectId: id, level: z.int(),
});
const messageFileView = z.object({
  id, name: z.string(), contentType: z.string(), bytes: z.int(), state: z.enum(['READY', 'DELETED']),
});
const messageView = z.object({
  id, threadId: id, accountId: id, direction: z.enum(['in', 'out', 'draft']),
  messageId: z.string().nullable(), from: address, to: z.array(address), cc: z.array(address),
  subject: z.string(), bodyText: z.string(), bodyHtml: z.string().nullable(),
  sentAt: z.string().nullable(), receivedAt: z.string().nullable(),
  createdBy: id.nullable(), files: z.array(messageFileView),
});
const threadView = z.object({
  id, applicationId: id, accountId: id, folderId: id, subject: z.string(),
  status: z.string(), assigneeUserId: id.nullable(), confirmerUserId: id.nullable(),
  urgency: z.int(), warningAt: z.string().nullable(), memo: z.string(),
  itemValues: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])),
  firstAt: z.string(), lastAt: z.string(), messageCount: z.int(),
});
const threadDetailView = threadView.extend({ messages: z.array(messageView) });
const settingsView = z.object({
  mailNotificationEnabled: z.boolean(), trashRetentionDays: z.int(), storageCap: z.int(),
  addressBookAppId: id.nullable(), addressBookNameFieldId: z.string().nullable(),
  addressBookEmailFieldId: z.string().nullable(),
});
const pullLogView = z.object({
  id, accountId: id, kind: z.enum(['oversize', 'error', 'info']),
  uid: z.number().nullable(), size: z.number().nullable(), reason: z.string(), createdAt: z.string(),
});
const transferConfigView = z.object({
  id, applicationId: id, targets: z.array(transferTarget),
  conditions: z.strictObject({ groups: z.array(sortConditions) }).nullable(),
  ownerUserId: id, enabled: z.boolean(),
});
const transferLogView = z.object({
  id, configId: id.nullable(), messageId: id, targetAppId: id, recordId: id.nullable(),
  status: z.enum(['succeeded', 'failed']), error: z.string().nullable(),
  kind: z.enum(['manual', 'auto']), createdAt: z.string(),
});
const okView = z.object({ ok: z.literal(true) });

export const mailSharingHttp = {
  applicationInput, accountInput, folderInput, itemDefInput, sortRuleInput, grantInput,
  signatureInput, settingsInput, threadPatchInput, bulkInput, composeInput,
  transferConfigInput, manualTransferInput, threadListQuery, pullLogQuery, addressBookQuery,
  recordMailQuery,
  applicationView, accountView, folderView, itemDefView, sortRuleView, grantView,
  messageView, messageFileView, threadView, threadDetailView, settingsView, pullLogView,
  transferConfigView, transferLogView, okView,
  applicationList: z.object({ applications: z.array(applicationView) }),
  accountList: z.object({ accounts: z.array(accountView) }),
  folderList: z.object({ folders: z.array(folderView) }),
  itemDefList: z.object({ itemDefs: z.array(itemDefView) }),
  sortRuleList: z.object({ sortRules: z.array(sortRuleView) }),
  grantList: z.object({ grants: z.array(grantView) }),
  threadList: z.object({ threads: z.array(threadView) }),
  pullLogList: z.object({ logs: z.array(pullLogView) }),
  transferConfigList: z.object({ configs: z.array(transferConfigView) }),
  transferLogList: z.object({ logs: z.array(transferLogView) }),
  transferResult: z.object({ logs: z.array(transferLogView) }),
  signatureView: z.object({ body: z.string() }),
  testView: z.object({ ok: z.literal(true), probe: z.enum(['imap', 'smtp']), server: z.string() }),
  addressBookList: z.object({ entries: z.array(z.object({ name: z.string(), email: z.string() })) }),
  recordMailList: z.object({
    items: z.array(z.object({
      messageId: id, threadId: id, applicationId: id, subject: z.string(),
      from: address, receivedAt: z.string().nullable(), transferredAt: z.string(),
    })),
    // Brief 2.6 (P2-7): the record's own mail-address field values, the
    // threads whose messages touch any of them (full message list per
    // thread = the thread tree; `matched` marks the touching messages)
    // and the transferred list above.
    emailAddresses: z.array(z.string()),
    threads: z.array(z.object({
      threadId: id, applicationId: id, subject: z.string(), status: z.string(),
      messages: z.array(z.object({
        messageId: id, direction: z.enum(['in', 'out', 'draft']),
        from: address, to: z.array(address), cc: z.array(address), subject: z.string(),
        receivedAt: z.string().nullable(), sentAt: z.string().nullable(), matched: z.boolean(),
      })),
    })),
  }),
};

// ---------------------------------------------------------------------------
// Shared domain helpers (also used by the worker pull engine).
// ---------------------------------------------------------------------------

/** Thread-grouping fallback key: reply/forward prefixes stripped. */
export function normalizeMailSubject(subject: string): string {
  let value = subject ?? '';
  for (;;) {
    const match = /^\s*(re|fw|fwd)(\[\d+\])?\s*[:：]\s*/i.exec(value);
    if (!match) break;
    value = value.slice(match[0].length);
  }
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface MailSortMessageView {
  fromText: string; toText: string; subject: string; bodyText: string;
}

export function mailSortMatches(conditions: MailSortConditions, message: MailSortMessageView): boolean {
  const fieldText = (field: string) => field === 'from' ? message.fromText
    : field === 'to' ? message.toText : field === 'subject' ? message.subject : message.bodyText;
  const results = conditions.clauses.map((clause) => {
    const haystack = fieldText(clause.field).toLowerCase();
    const needle = clause.value.trim().toLowerCase();
    return clause.op === 'equals' ? haystack.trim() === needle : haystack.includes(needle);
  });
  return conditions.match === 'all' ? results.every(Boolean) : results.some(Boolean);
}

export async function mailSettingsOf(tx: TenantTransaction, tenantId: string) {
  const [row] = await tx.select().from(mailSettings).where(eq(mailSettings.tenantId, tenantId));
  return row ?? {
    tenantId, mailNotificationEnabled: true, trashRetentionDays: 30, storageCap: 100_000,
    addressBookAppId: null, addressBookNameFieldId: null, addressBookEmailFieldId: null,
    updatedBy: null, createdAt: '', updatedAt: '',
  };
}

/** MAIL rows in the notification center (the PEOPLE insert shape). */
export async function insertMailNotification(tx: TenantTransaction, input: {
  tenantId: string; recipientId: string; kind: string; entityKey: string;
  title: string; body: string; payload: Record<string, unknown>; emailEnabled: boolean;
}) {
  await tx.insert(notifications).values({
    tenantId: input.tenantId, sourceType: 'MAIL', appId: null, recordId: null, eventId: null,
    userId: input.recipientId, ruleKey: `mail:${input.kind}`, title: input.title, body: input.body,
    sourceEventId: randomUUID(),
    dedupKey: `mail:${input.kind}:${input.entityKey}:${input.recipientId}`,
    eventType: `MAIL_${input.kind.toUpperCase()}`, targetRole: null,
    payload: input.payload, occurredAt: new Date().toISOString(),
    emailState: input.emailEnabled ? 'pending' : 'skipped',
  }).onConflictDoNothing();
}

type Tx = TenantTransaction;
type MemberRow = { userId: string; isAdmin: boolean; disabledAt: string | null };

@Injectable()
export class MailSharingService {
  private readonly storage = localAttachmentStorage();

  constructor(
    private readonly gates: FeatureGateService,
    private readonly appSchema: AppSchemaService,
    private readonly recordsService: RecordService,
    private readonly fileService: FileService,
  ) {}

  private async run<T>(context: TenantContext, action: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenantTransaction(context, async (tx) => {
      if (!await this.gates.isUsable(tx, context, MAIL_GATE)) throw new NotFoundException();
      try {
        return await action(tx);
      } catch (error) {
        // A 0121 cap trigger rejection surfaces with the stable code.
        throw asMailLimitError(error) ?? error;
      }
    });
  }

  private async member(tx: Tx, tenantId: string, userId: string): Promise<MemberRow | undefined> {
    const [row] = await tx.select({
      userId: tenantMembers.userId, isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
    }).from(tenantMembers).where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)));
    return row;
  }

  /** Effective level of the caller on one mail application (0 = none). */
  async levelOf(tx: Tx, context: TenantContext, applicationId: string): Promise<number> {
    const me = await this.member(tx, context.tenantId, context.userId);
    if (!me || me.disabledAt) return 0;
    if (me.isAdmin) return 15;
    let level = 0;
    const direct = await tx.select({ level: mailApplicationGrants.level }).from(mailApplicationGrants)
      .where(and(eq(mailApplicationGrants.tenantId, context.tenantId),
        eq(mailApplicationGrants.applicationId, applicationId),
        eq(mailApplicationGrants.subjectType, 'user'), eq(mailApplicationGrants.subjectId, context.userId)));
    for (const row of direct) level |= row.level;
    const groups = await tx.select({ groupId: groupMembers.groupId }).from(groupMembers)
      .where(and(eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, context.userId)));
    if (groups.length) {
      const groupGrants = await tx.select({ level: mailApplicationGrants.level }).from(mailApplicationGrants)
        .where(and(eq(mailApplicationGrants.tenantId, context.tenantId),
          eq(mailApplicationGrants.applicationId, applicationId),
          eq(mailApplicationGrants.subjectType, 'group'),
          inArray(mailApplicationGrants.subjectId, groups.map((row) => row.groupId))));
      for (const row of groupGrants) level |= row.level;
    }
    return level;
  }

  private async requireLevel(tx: Tx, context: TenantContext, applicationId: string, level: number) {
    const [application] = await tx.select().from(mailApplications)
      .where(and(eq(mailApplications.tenantId, context.tenantId), eq(mailApplications.id, applicationId)));
    if (!application) throw new NotFoundException();
    const mine = await this.levelOf(tx, context, applicationId);
    if (!(mine & MAIL_LEVEL.view)) throw new NotFoundException();
    if ((mine & level) !== level) throw new BadRequestException({ code: 'mail_level_required', message: '権限が不足しています' });
    return { application, level: mine };
  }

  private async requireAdmin(tx: Tx, context: TenantContext) {
    const me = await this.member(tx, context.tenantId, context.userId);
    if (!me || me.disabledAt || !me.isAdmin) throw new NotFoundException();
    return me;
  }

  /**
   * Send gate under the brief section 6 inclusion model (P2-4): send
   * presupposes view + edit. Grants are normalized at set time, so this
   * only bites for rows written before the normalization existed.
   */
  private async requireSend(tx: Tx, context: TenantContext, applicationId: string) {
    const result = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.send);
    if ((result.level & (MAIL_LEVEL.view | MAIL_LEVEL.edit)) !== (MAIL_LEVEL.view | MAIL_LEVEL.edit)) {
      throw new BadRequestException({
        code: 'mail_level_required', message: '送信には閲覧と編集の権限も必要です',
      });
    }
    return result;
  }

  private applicationView(row: typeof mailApplications.$inferSelect, level: number) {
    return {
      id: row.id, name: row.name, description: row.description, sort: row.sort,
      customStatuses: row.customStatuses, htmlAllowed: row.htmlAllowed,
      attachmentsAllowed: row.attachmentsAllowed, keepAttachments: row.keepAttachments,
      createdBy: row.createdBy, level, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  private accountView(row: typeof mailAccounts.$inferSelect) {
    return {
      id: row.id, applicationId: row.applicationId, address: row.address, displayName: row.displayName,
      imapHost: row.imapHost, imapPort: row.imapPort, imapEncryption: row.imapEncryption,
      imapAuthUser: row.imapAuthUser, smtpHost: row.smtpHost, smtpPort: row.smtpPort,
      smtpEncryption: row.smtpEncryption, smtpAuthUser: row.smtpAuthUser,
      imapPasswordConfigured: Boolean(row.imapCredentialCipher),
      smtpPasswordConfigured: row.smtpCredentialCipher !== null,
      lastUid: Number(row.lastUid), lastPullAt: row.lastPullAt, lastPullStatus: row.lastPullStatus,
      failStreak: row.failStreak, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  // -- applications ---------------------------------------------------------

  async listApplications(context: TenantContext) {
    return this.run(context, async (tx) => {
      const rows = await tx.select().from(mailApplications)
        .where(eq(mailApplications.tenantId, context.tenantId))
        .orderBy(mailApplications.sort, mailApplications.createdAt);
      const views = [];
      for (const row of rows) {
        const level = await this.levelOf(tx, context, row.id);
        if (level & MAIL_LEVEL.view) views.push(this.applicationView(row, level));
      }
      return { applications: views };
    });
  }

  async createApplication(context: TenantContext, body: unknown) {
    const input = parseInput(applicationInput, body);
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      // P2-1: mail applications are capped at 5 per tenant (brief 2.1);
      // the 0121 trigger is the database-side backstop for races.
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(mailApplications).where(eq(mailApplications.tenantId, context.tenantId));
      if (count >= MAIL_APPLICATION_LIMIT) throw mailLimitError('mail_application_limit');
      const [row] = await tx.insert(mailApplications).values({
        tenantId: context.tenantId, name: input.name, description: input.description,
        customStatuses: input.customStatuses, htmlAllowed: input.htmlAllowed,
        attachmentsAllowed: input.attachmentsAllowed, keepAttachments: input.keepAttachments,
        createdBy: context.userId,
      }).returning();
      for (const [sort, key, name] of [
        [0, 'inbox', '受信箱'], [1, 'sent', '送信済み'], [2, 'drafts', '下書き'], [3, 'trash', 'ごみ箱'],
      ] as const) {
        await tx.insert(mailFolders).values({
          tenantId: context.tenantId, applicationId: row.id, kind: 'system', systemKey: key, name, sort,
        });
      }
      await writeTenantAudit(tx, context, 'mail.application.created', 'mail_application', row.id, { name: row.name });
      return this.applicationView(row, 15);
    });
  }

  async updateApplication(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(applicationInput, body);
    return this.run(context, async (tx) => {
      const { application, level } = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [row] = await tx.update(mailApplications).set({
        name: input.name, description: input.description, customStatuses: input.customStatuses,
        htmlAllowed: input.htmlAllowed, attachmentsAllowed: input.attachmentsAllowed,
        keepAttachments: input.keepAttachments, updatedAt: new Date().toISOString(),
      }).where(and(eq(mailApplications.tenantId, context.tenantId), eq(mailApplications.id, applicationId))).returning();
      await writeTenantAudit(tx, context, 'mail.application.updated', 'mail_application', applicationId, { name: application.name });
      return this.applicationView(row, level);
    });
  }

  async deleteApplication(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      // Purge stored bytes first (attachments + raw MIME), then the rows
      // cascade. A storage failure aborts the delete rather than
      // orphaning bytes.
      const messageRows = await tx.select({ id: mailMessages.id }).from(mailMessages)
        .innerJoin(mailThreads, and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, mailMessages.threadId)))
        .where(eq(mailThreads.applicationId, applicationId));
      const fileRows = await tx.select({ id: mailMessageFiles.id }).from(mailMessageFiles)
        .where(and(eq(mailMessageFiles.tenantId, context.tenantId),
          inArray(mailMessageFiles.messageId, messageRows.map((row) => row.id))));
      for (const file of fileRows) await this.storage.remove(mailAttachmentKey(context.tenantId, applicationId, file.id));
      for (const message of messageRows) await this.storage.remove(mailRawKey(context.tenantId, applicationId, message.id));
      await tx.delete(mailApplications)
        .where(and(eq(mailApplications.tenantId, context.tenantId), eq(mailApplications.id, applicationId)));
      await writeTenantAudit(tx, context, 'mail.application.deleted', 'mail_application', applicationId, {});
      return { ok: true as const };
    });
  }

  // -- accounts ---------------------------------------------------------------

  async listAccounts(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const rows = await tx.select().from(mailAccounts)
        .where(and(eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId)))
        .orderBy(mailAccounts.createdAt);
      return { accounts: rows.map((row) => this.accountView(row)) };
    });
  }

  async createAccount(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(accountInput, body);
    if (!input.imapPassword) throw new BadRequestException({ code: 'mail_password_required', message: 'IMAPパスワードは必須です' });
    const imapPassword = input.imapPassword;
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      // P2-1: mail accounts are capped at 5 per application (brief 2.1).
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(mailAccounts).where(and(eq(mailAccounts.tenantId, context.tenantId),
          eq(mailAccounts.applicationId, applicationId)));
      if (count >= MAIL_ACCOUNT_LIMIT) throw mailLimitError('mail_account_limit');
      const [row] = await tx.insert(mailAccounts).values({
        tenantId: context.tenantId, applicationId, address: input.address, displayName: input.displayName,
        imapHost: input.imapHost, imapPort: input.imapPort, imapEncryption: input.imapEncryption,
        imapAuthUser: input.imapAuthUser, smtpHost: input.smtpHost, smtpPort: input.smtpPort,
        smtpEncryption: input.smtpEncryption, smtpAuthUser: input.smtpAuthUser,
        imapCredentialCipher: encryptWebhookSecret(imapPassword),
        smtpCredentialCipher: input.smtpPassword ? encryptWebhookSecret(input.smtpPassword) : null,
        createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'mail.account.created', 'mail_account', row.id, { address: row.address });
      return this.accountView(row);
    });
  }

  async updateAccount(context: TenantContext, applicationId: string, accountId: string, body: unknown) {
    const input = parseInput(accountInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [existing] = await tx.select().from(mailAccounts).where(and(
        eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId),
        eq(mailAccounts.id, accountId)));
      if (!existing) throw new NotFoundException();
      const [row] = await tx.update(mailAccounts).set({
        address: input.address, displayName: input.displayName,
        imapHost: input.imapHost, imapPort: input.imapPort, imapEncryption: input.imapEncryption,
        imapAuthUser: input.imapAuthUser, smtpHost: input.smtpHost, smtpPort: input.smtpPort,
        smtpEncryption: input.smtpEncryption, smtpAuthUser: input.smtpAuthUser,
        ...(input.imapPassword ? { imapCredentialCipher: encryptWebhookSecret(input.imapPassword) } : {}),
        ...(input.smtpPassword !== undefined
          ? { smtpCredentialCipher: input.smtpPassword ? encryptWebhookSecret(input.smtpPassword) : null } : {}),
        updatedAt: new Date().toISOString(),
      }).where(eq(mailAccounts.id, accountId)).returning();
      await writeTenantAudit(tx, context, 'mail.account.updated', 'mail_account', accountId, { address: row.address });
      return this.accountView(row);
    });
  }

  async deleteAccount(context: TenantContext, applicationId: string, accountId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const deleted = await tx.delete(mailAccounts).where(and(
        eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId),
        eq(mailAccounts.id, accountId))).returning({ id: mailAccounts.id });
      if (!deleted.length) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.account.deleted', 'mail_account', accountId, {});
      return { ok: true as const };
    });
  }

  /**
   * Connection tests (brief 2.1, P2-3): the receive (IMAP) and send
   * (SMTP) probes are SEPARATE endpoints. A failure answers the stable
   * code `mail_connection_failed` plus a structured `category`
   * (auth / connection / tls / other) and a fixed per-category message
   * -- the raw server response and stack are never returned.
   */
  async testAccountConnection(context: TenantContext, applicationId: string, accountId: string,
    probe: 'imap' | 'smtp') {
    const account = await this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [row] = await tx.select().from(mailAccounts).where(and(
        eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId),
        eq(mailAccounts.id, accountId)));
      if (!row) throw new NotFoundException();
      return row;
    });
    const { testImapConnection, classifyMailPullError } = await import('./mail-pull.js');
    const categoryMessages = {
      auth: '認証に失敗しました', connection: 'サーバーへ接続できませんでした',
      tls: 'TLS／証明書の検証に失敗しました', other: '接続テストに失敗しました',
    } as const;
    const fail = (error: unknown): never => {
      const category = classifyMailPullError(error);
      throw new BadRequestException({
        code: 'mail_connection_failed', probe, category, message: categoryMessages[category],
      });
    };
    if (probe === 'imap') {
      try {
        await testImapConnection(account);
      } catch (error) {
        fail(error);
      }
      return { ok: true as const, probe, server: `${account.imapHost}:${account.imapPort}` };
    }
    const transport = tenantSmtpTransport({
      fromAddress: account.address, host: account.smtpHost, port: account.smtpPort,
      encryption: account.smtpEncryption, authEnabled: true, authUser: account.smtpAuthUser,
      password: decryptWebhookSecret(account.smtpCredentialCipher ?? account.imapCredentialCipher),
    });
    try {
      await transport.verify();
    } catch (error) {
      fail(error);
    } finally {
      transport.close();
    }
    return { ok: true as const, probe, server: `${account.smtpHost}:${account.smtpPort}` };
  }

  // -- folders ----------------------------------------------------------------

  private async folderViews(tx: Tx, tenantId: string, applicationId: string) {
    const rows = await tx.select().from(mailFolders)
      .where(and(eq(mailFolders.tenantId, tenantId), eq(mailFolders.applicationId, applicationId)))
      .orderBy(mailFolders.sort, mailFolders.createdAt);
    const views = [];
    for (const row of rows) {
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(mailThreads)
        .where(and(eq(mailThreads.tenantId, tenantId), eq(mailThreads.folderId, row.id)));
      views.push({
        id: row.id, applicationId: row.applicationId, kind: row.kind, systemKey: row.systemKey,
        name: row.name, sort: row.sort, threadCount: count,
      });
    }
    return views;
  }

  async listFolders(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      return { folders: await this.folderViews(tx, context.tenantId, applicationId) };
    });
  }

  async createFolder(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(folderInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [row] = await tx.insert(mailFolders).values({
        tenantId: context.tenantId, applicationId, kind: 'custom', systemKey: null, name: input.name, sort: 100,
      }).returning();
      await writeTenantAudit(tx, context, 'mail.folder.created', 'mail_folder', row.id, { name: row.name });
      return { id: row.id, applicationId: row.applicationId, kind: row.kind, systemKey: row.systemKey, name: row.name, sort: row.sort, threadCount: 0 };
    });
  }

  async renameFolder(context: TenantContext, applicationId: string, folderId: string, body: unknown) {
    const input = parseInput(folderInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [row] = await tx.update(mailFolders).set({ name: input.name, updatedAt: new Date().toISOString() })
        .where(and(eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
          eq(mailFolders.id, folderId))).returning();
      if (!row) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.folder.renamed', 'mail_folder', folderId, { name: row.name });
      return { id: row.id, applicationId: row.applicationId, kind: row.kind, systemKey: row.systemKey, name: row.name, sort: row.sort, threadCount: 0 };
    });
  }

  async deleteFolder(context: TenantContext, applicationId: string, folderId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const [folder] = await tx.select().from(mailFolders).where(and(
        eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
        eq(mailFolders.id, folderId)));
      if (!folder) throw new NotFoundException();
      if (folder.kind === 'system') throw new BadRequestException({ code: 'mail_system_folder', message: 'システムフォルダは削除できません' });
      const [inbox] = await tx.select().from(mailFolders).where(and(
        eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
        eq(mailFolders.systemKey, 'inbox')));
      await tx.update(mailThreads).set({ folderId: inbox.id, updatedAt: new Date().toISOString() })
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.folderId, folderId)));
      await tx.delete(mailFolders).where(eq(mailFolders.id, folderId));
      await writeTenantAudit(tx, context, 'mail.folder.deleted', 'mail_folder', folderId, { name: folder.name });
      return { ok: true as const };
    });
  }

  async systemFolder(tx: Tx, tenantId: string, applicationId: string, key: 'inbox' | 'sent' | 'drafts' | 'trash') {
    const [row] = await tx.select().from(mailFolders).where(and(
      eq(mailFolders.tenantId, tenantId), eq(mailFolders.applicationId, applicationId),
      eq(mailFolders.systemKey, key)));
    if (!row) throw new Error(`mail system folder missing: ${key}`);
    return row;
  }

  // -- item definitions ---------------------------------------------------------

  async listItemDefs(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const rows = await tx.select().from(mailItemDefs)
        .where(and(eq(mailItemDefs.tenantId, context.tenantId), eq(mailItemDefs.applicationId, applicationId)))
        .orderBy(mailItemDefs.sort, mailItemDefs.createdAt);
      return { itemDefs: rows.map((row) => ({
        id: row.id, applicationId: row.applicationId, name: row.name, type: row.type,
        options: row.options, sort: row.sort,
      })) };
    });
  }

  async createItemDef(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(itemDefInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      // P2-1: mail item definitions are capped at 20 per application
      // (brief 2.3 / U-J4-02).
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(mailItemDefs).where(and(eq(mailItemDefs.tenantId, context.tenantId),
          eq(mailItemDefs.applicationId, applicationId)));
      if (count >= MAIL_ITEM_DEF_LIMIT) throw mailLimitError('mail_item_def_limit');
      const [row] = await tx.insert(mailItemDefs).values({
        tenantId: context.tenantId, applicationId, name: input.name, type: input.type,
        options: input.type === 'choice' ? input.options : [], sort: 0,
      }).returning();
      return { id: row.id, applicationId: row.applicationId, name: row.name, type: row.type, options: row.options, sort: row.sort };
    });
  }

  async updateItemDef(context: TenantContext, applicationId: string, itemDefId: string, body: unknown) {
    const input = parseInput(itemDefInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [row] = await tx.update(mailItemDefs).set({
        name: input.name, type: input.type,
        options: input.type === 'choice' ? input.options : [], updatedAt: new Date().toISOString(),
      }).where(and(eq(mailItemDefs.tenantId, context.tenantId),
        eq(mailItemDefs.applicationId, applicationId), eq(mailItemDefs.id, itemDefId))).returning();
      if (!row) throw new NotFoundException();
      return { id: row.id, applicationId: row.applicationId, name: row.name, type: row.type, options: row.options, sort: row.sort };
    });
  }

  async deleteItemDef(context: TenantContext, applicationId: string, itemDefId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const deleted = await tx.delete(mailItemDefs).where(and(
        eq(mailItemDefs.tenantId, context.tenantId), eq(mailItemDefs.applicationId, applicationId),
        eq(mailItemDefs.id, itemDefId))).returning({ id: mailItemDefs.id });
      if (!deleted.length) throw new NotFoundException();
      return { ok: true as const };
    });
  }

  /** Validate + normalize an itemValues payload against the definitions. */
  async validateItemValues(tx: Tx, tenantId: string, applicationId: string,
    values: Record<string, MailItemValue>): Promise<Record<string, MailItemValue>> {
    const defs = await tx.select().from(mailItemDefs)
      .where(and(eq(mailItemDefs.tenantId, tenantId), eq(mailItemDefs.applicationId, applicationId)));
    const byId = new Map(defs.map((def) => [def.id, def]));
    const out: Record<string, MailItemValue> = {};
    for (const [key, value] of Object.entries(values)) {
      const def = byId.get(key);
      if (!def) throw new BadRequestException({ code: 'mail_item_unknown', message: `不明な項目です: ${key}` });
      if (value === null) { out[key] = null; continue; }
      if (def.type === 'text') {
        if (typeof value !== 'string') throw new BadRequestException({ code: 'mail_item_type', message: `項目「${def.name}」は文字列で指定してください` });
        out[key] = value;
      } else if (def.type === 'choice') {
        const list = Array.isArray(value) ? value : [value];
        for (const entry of list) {
          if (typeof entry !== 'string' || !def.options.includes(entry)) {
            throw new BadRequestException({ code: 'mail_item_option', message: `項目「${def.name}」の選択肢にありません: ${entry}` });
          }
        }
        out[key] = list;
      } else {
        const list = Array.isArray(value) ? value : [value];
        for (const entry of list) {
          if (typeof entry !== 'string') throw new BadRequestException({ code: 'mail_item_type', message: `項目「${def.name}」はメンバーで指定してください` });
          const member = await this.member(tx, tenantId, entry);
          if (!member || member.disabledAt) throw new BadRequestException({ code: 'mail_item_member', message: `項目「${def.name}」のメンバーが見つかりません` });
        }
        out[key] = list;
      }
    }
    return out;
  }

  // -- sort rules ---------------------------------------------------------------

  async listSortRules(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const rows = await tx.select().from(mailSortRules)
        .where(and(eq(mailSortRules.tenantId, context.tenantId), eq(mailSortRules.applicationId, applicationId)))
        .orderBy(mailSortRules.sort, mailSortRules.createdAt);
      return { sortRules: rows.map((row) => ({
        id: row.id, applicationId: row.applicationId, conditions: row.conditions,
        actions: row.actions, enabled: row.enabled, sort: row.sort, createdBy: row.createdBy,
      })) };
    });
  }

  private async validateSortActions(tx: Tx, context: TenantContext, applicationId: string, actions: z.infer<typeof sortActions>): Promise<z.infer<typeof sortActions>> {
    if (actions.folderId) {
      const [folder] = await tx.select({ id: mailFolders.id }).from(mailFolders).where(and(
        eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
        eq(mailFolders.id, actions.folderId)));
      if (!folder) throw new BadRequestException({ code: 'mail_folder_unknown', message: '振り分け先フォルダが見つかりません' });
    }
    const itemValues = actions.itemValues
      ? await this.validateItemValues(tx, context.tenantId, applicationId, actions.itemValues)
      : undefined;
    if (actions.assigneeUserId) {
      const member = await this.member(tx, context.tenantId, actions.assigneeUserId);
      if (!member || member.disabledAt) throw new BadRequestException({ code: 'mail_assignee_unknown', message: '担当者が見つかりません' });
    }
    return itemValues ? { ...actions, itemValues } : actions;
  }

  async createSortRule(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(sortRuleInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const actions = await this.validateSortActions(tx, context, applicationId, input.actions);
      const [row] = await tx.insert(mailSortRules).values({
        tenantId: context.tenantId, applicationId, conditions: input.conditions,
        actions: actions as MailSortActions, enabled: input.enabled, createdBy: context.userId,
      }).returning();
      await writeTenantAudit(tx, context, 'mail.sort_rule.created', 'mail_sort_rule', row.id,
        { enabled: row.enabled });
      return { id: row.id, applicationId: row.applicationId, conditions: row.conditions, actions: row.actions, enabled: row.enabled, sort: row.sort, createdBy: row.createdBy };
    });
  }

  async updateSortRule(context: TenantContext, applicationId: string, ruleId: string, body: unknown) {
    const input = parseInput(sortRuleInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const actions = await this.validateSortActions(tx, context, applicationId, input.actions);
      const [row] = await tx.update(mailSortRules).set({
        conditions: input.conditions, actions: actions as MailSortActions, enabled: input.enabled,
        updatedAt: new Date().toISOString(),
      }).where(and(eq(mailSortRules.tenantId, context.tenantId),
        eq(mailSortRules.applicationId, applicationId), eq(mailSortRules.id, ruleId))).returning();
      if (!row) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.sort_rule.updated', 'mail_sort_rule', ruleId,
        { enabled: row.enabled });
      return { id: row.id, applicationId: row.applicationId, conditions: row.conditions, actions: row.actions, enabled: row.enabled, sort: row.sort, createdBy: row.createdBy };
    });
  }

  async deleteSortRule(context: TenantContext, applicationId: string, ruleId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const deleted = await tx.delete(mailSortRules).where(and(
        eq(mailSortRules.tenantId, context.tenantId), eq(mailSortRules.applicationId, applicationId),
        eq(mailSortRules.id, ruleId))).returning({ id: mailSortRules.id });
      if (!deleted.length) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.sort_rule.deleted', 'mail_sort_rule', ruleId, {});
      return { ok: true as const };
    });
  }

  // -- grants -------------------------------------------------------------------

  async listGrants(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const rows = await tx.select().from(mailApplicationGrants)
        .where(and(eq(mailApplicationGrants.tenantId, context.tenantId),
          eq(mailApplicationGrants.applicationId, applicationId)))
        .orderBy(mailApplicationGrants.createdAt);
      return { grants: rows.map((row) => ({
        id: row.id, applicationId: row.applicationId, subjectType: row.subjectType,
        subjectId: row.subjectId, level: row.level,
      })) };
    });
  }

  async upsertGrant(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(grantInput, body);
    // Brief section 6 inclusion model (P2-4): edit/delete presuppose
    // view, send presupposes view + edit. An inconsistent grant is a
    // setting-time error, never silently stored.
    const has = (bit: number) => (input.level & bit) !== 0;
    if ((has(MAIL_LEVEL.edit) || has(MAIL_LEVEL.delete)) && !has(MAIL_LEVEL.view)) {
      throw new BadRequestException({
        code: 'mail_grant_inconsistent', message: '編集・削除の付与には閲覧が必要です',
      });
    }
    if (has(MAIL_LEVEL.send) && !(has(MAIL_LEVEL.view) && has(MAIL_LEVEL.edit))) {
      throw new BadRequestException({
        code: 'mail_grant_inconsistent', message: '送信の付与には閲覧と編集が必要です',
      });
    }
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [application] = await tx.select({ id: mailApplications.id }).from(mailApplications)
        .where(and(eq(mailApplications.tenantId, context.tenantId), eq(mailApplications.id, applicationId)));
      if (!application) throw new NotFoundException();
      if (input.subjectType === 'user') {
        const member = await this.member(tx, context.tenantId, input.subjectId);
        if (!member) throw new BadRequestException({ code: 'mail_grant_subject', message: '対象メンバーが見つかりません' });
      } else {
        const [group] = await tx.select({ id: memberGroups.id }).from(memberGroups)
          .where(and(eq(memberGroups.tenantId, context.tenantId), eq(memberGroups.id, input.subjectId)));
        if (!group) throw new BadRequestException({ code: 'mail_grant_subject', message: '対象グループが見つかりません' });
      }
      const [row] = await tx.insert(mailApplicationGrants).values({
        tenantId: context.tenantId, applicationId, subjectType: input.subjectType,
        subjectId: input.subjectId, level: input.level,
      }).onConflictDoUpdate({
        target: [mailApplicationGrants.tenantId, mailApplicationGrants.applicationId,
          mailApplicationGrants.subjectType, mailApplicationGrants.subjectId],
        set: { level: input.level, updatedAt: new Date().toISOString() },
      }).returning();
      await writeTenantAudit(tx, context, 'mail.grant.updated', 'mail_application', applicationId,
        { subjectType: input.subjectType, subjectId: input.subjectId, level: input.level });
      return { id: row.id, applicationId: row.applicationId, subjectType: row.subjectType, subjectId: row.subjectId, level: row.level };
    });
  }

  async deleteGrant(context: TenantContext, applicationId: string, grantId: string) {
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const [existing] = await tx.select().from(mailApplicationGrants).where(and(
        eq(mailApplicationGrants.tenantId, context.tenantId),
        eq(mailApplicationGrants.applicationId, applicationId),
        eq(mailApplicationGrants.id, grantId)));
      if (!existing) throw new NotFoundException();
      await tx.delete(mailApplicationGrants).where(eq(mailApplicationGrants.id, grantId));
      await writeTenantAudit(tx, context, 'mail.grant.deleted', 'mail_application', applicationId,
        { subjectType: existing.subjectType, subjectId: existing.subjectId, level: existing.level });
      return { ok: true as const };
    });
  }

  // -- signatures + settings ------------------------------------------------------

  async getSignature(context: TenantContext, applicationId: string, accountId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [row] = await tx.select().from(mailSignatures).where(and(
        eq(mailSignatures.tenantId, context.tenantId), eq(mailSignatures.userId, context.userId),
        eq(mailSignatures.accountId, accountId)));
      return { body: row?.body ?? '' };
    });
  }

  async putSignature(context: TenantContext, applicationId: string, accountId: string, body: unknown) {
    const input = parseInput(signatureInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [account] = await tx.select({ id: mailAccounts.id }).from(mailAccounts).where(and(
        eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId),
        eq(mailAccounts.id, accountId)));
      if (!account) throw new NotFoundException();
      await tx.insert(mailSignatures).values({
        tenantId: context.tenantId, userId: context.userId, accountId, body: input.body,
      }).onConflictDoUpdate({
        target: [mailSignatures.tenantId, mailSignatures.userId, mailSignatures.accountId],
        set: { body: input.body, updatedAt: new Date().toISOString() },
      });
      return { body: input.body };
    });
  }

  async getSettings(context: TenantContext) {
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const row = await mailSettingsOf(tx, context.tenantId);
      return {
        mailNotificationEnabled: row.mailNotificationEnabled, trashRetentionDays: row.trashRetentionDays,
        storageCap: row.storageCap, addressBookAppId: row.addressBookAppId,
        addressBookNameFieldId: row.addressBookNameFieldId, addressBookEmailFieldId: row.addressBookEmailFieldId,
      };
    });
  }

  async updateSettings(context: TenantContext, body: unknown) {
    const input = parseInput(settingsInput, body);
    return this.run(context, async (tx) => {
      await this.requireAdmin(tx, context);
      const current = await mailSettingsOf(tx, context.tenantId);
      const next = {
        mailNotificationEnabled: input.mailNotificationEnabled ?? current.mailNotificationEnabled,
        trashRetentionDays: input.trashRetentionDays ?? current.trashRetentionDays,
        storageCap: input.storageCap ?? current.storageCap,
        addressBookAppId: input.addressBookAppId !== undefined ? input.addressBookAppId : current.addressBookAppId,
        addressBookNameFieldId: input.addressBookNameFieldId !== undefined ? input.addressBookNameFieldId : current.addressBookNameFieldId,
        addressBookEmailFieldId: input.addressBookEmailFieldId !== undefined ? input.addressBookEmailFieldId : current.addressBookEmailFieldId,
      };
      await tx.insert(mailSettings).values({
        tenantId: context.tenantId, ...next, updatedBy: context.userId,
      }).onConflictDoUpdate({
        target: [mailSettings.tenantId],
        set: { ...next, updatedBy: context.userId, updatedAt: new Date().toISOString() },
      });
      await writeTenantAudit(tx, context, 'mail.settings.updated', 'tenant', context.tenantId, { ...next });
      return next;
    });
  }

  // -- threads --------------------------------------------------------------------

  private threadView(row: typeof mailThreads.$inferSelect) {
    return {
      id: row.id, applicationId: row.applicationId, accountId: row.accountId, folderId: row.folderId,
      subject: row.subject, status: row.status, assigneeUserId: row.assigneeUserId,
      confirmerUserId: row.confirmerUserId, urgency: row.urgency, warningAt: row.warningAt,
      memo: row.memo, itemValues: row.itemValues, firstAt: row.firstAt, lastAt: row.lastAt,
      messageCount: row.messageCount,
    };
  }

  private async messageViews(tx: Tx, tenantId: string, messageRows: (typeof mailMessages.$inferSelect)[]) {
    const views = [];
    for (const row of messageRows) {
      const files = await tx.select().from(mailMessageFiles)
        .where(and(eq(mailMessageFiles.tenantId, tenantId), eq(mailMessageFiles.messageId, row.id)))
        .orderBy(mailMessageFiles.createdAt);
      views.push({
        id: row.id, threadId: row.threadId, accountId: row.accountId, direction: row.direction,
        messageId: row.messageId, from: row.fromAddr, to: row.toAddrs, cc: row.ccAddrs,
        subject: row.subject, bodyText: row.bodyText, bodyHtml: row.bodyHtml,
        sentAt: row.sentAt, receivedAt: row.receivedAt, createdBy: row.createdBy,
        files: files.map((file) => ({
          id: file.id, name: file.name, contentType: file.contentType, bytes: file.bytes, state: file.state,
        })),
      });
    }
    return views;
  }

  /** Shared filter conditions for the thread list and the CSV export
   * (brief 2.3 dimensions, P2-8). */
  private threadConditions(tx: Tx, tenantId: string, applicationId: string,
    input: z.infer<typeof threadListQuery>) {
    const conditions = [
      eq(mailThreads.tenantId, tenantId), eq(mailThreads.applicationId, applicationId),
    ];
    if (input.folderId) conditions.push(eq(mailThreads.folderId, input.folderId));
    if (input.accountId) conditions.push(eq(mailThreads.accountId, input.accountId));
    if (input.status) conditions.push(eq(mailThreads.status, input.status));
    if (input.assigneeUserId) conditions.push(eq(mailThreads.assigneeUserId, input.assigneeUserId));
    if (input.confirmerUserId) conditions.push(eq(mailThreads.confirmerUserId, input.confirmerUserId));
    if (input.urgency) conditions.push(eq(mailThreads.urgency, input.urgency));
    if (input.itemDefId) {
      if (input.itemValue !== undefined) {
        // Item values are stored as a scalar (text) or an array
        // (choice / member); both shapes match.
        conditions.push(sql`(${mailThreads.itemValues} -> ${input.itemDefId}
          @> ${JSON.stringify([input.itemValue])}::jsonb
          OR ${mailThreads.itemValues} ->> ${input.itemDefId} = ${input.itemValue})`);
      } else {
        conditions.push(sql`${mailThreads.itemValues} ? ${input.itemDefId}`);
      }
    }
    if (input.from) conditions.push(sql`${mailThreads.lastAt} >= ${input.from}::timestamptz`);
    if (input.to) conditions.push(sql`${mailThreads.lastAt} <= ${input.to}::timestamptz`);
    if (input.body) {
      const needle = `%${input.body.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const matching = tx.select({ id: mailMessages.threadId }).from(mailMessages)
        .where(and(eq(mailMessages.tenantId, tenantId),
          sql`${mailMessages.bodyText} ILIKE ${needle}`));
      conditions.push(inArray(mailThreads.id, matching));
    }
    if (input.q) {
      const needle = `%${input.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      conditions.push(sql`(${mailThreads.subject} ILIKE ${needle} OR ${mailThreads.memo} ILIKE ${needle})`);
    }
    return conditions;
  }

  async listThreads(context: TenantContext, applicationId: string, query: unknown) {
    const input = parseInput(threadListQuery, query);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const conditions = this.threadConditions(tx, context.tenantId, applicationId, input);
      if (input.after) {
        const [anchor] = await tx.select({ lastAt: mailThreads.lastAt }).from(mailThreads)
          .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, input.after)));
        if (!anchor) throw new BadRequestException('Invalid thread cursor');
        conditions.push(sql`(${mailThreads.lastAt}, ${mailThreads.id}) < (${anchor.lastAt}::timestamptz, ${input.after}::uuid)`);
      }
      const rows = await tx.select().from(mailThreads).where(and(...conditions))
        .orderBy(desc(mailThreads.lastAt), desc(mailThreads.id)).limit(input.limit);
      return { threads: rows.map((row) => this.threadView(row)) };
    });
  }

  async getThread(context: TenantContext, applicationId: string, threadId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [thread] = await tx.select().from(mailThreads).where(and(
        eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, applicationId),
        eq(mailThreads.id, threadId)));
      if (!thread) throw new NotFoundException();
      const messageRows = await tx.select().from(mailMessages)
        .where(and(eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.threadId, threadId)))
        .orderBy(mailMessages.createdAt);
      // Brief section 7: opening a thread detail is itself audited.
      await writeTenantAudit(tx, context, 'mail.thread.viewed', 'mail_thread', threadId, {});
      return { ...this.threadView(thread), messages: await this.messageViews(tx, context.tenantId, messageRows) };
    });
  }

  private async assertStatus(tx: Tx, tenantId: string, applicationId: string, status: string) {
    const [application] = await tx.select({ customStatuses: mailApplications.customStatuses })
      .from(mailApplications).where(and(eq(mailApplications.tenantId, tenantId), eq(mailApplications.id, applicationId)));
    const allowed = [...BUILTIN_STATUSES, ...(application?.customStatuses ?? [])];
    if (!allowed.includes(status)) throw new BadRequestException({ code: 'mail_status_unknown', message: `不明なステータスです: ${status}` });
  }

  private async notifyAssignment(tx: Tx, context: TenantContext, applicationId: string,
    thread: typeof mailThreads.$inferSelect, kind: 'assigned' | 'confirmation') {
    const recipient = kind === 'assigned' ? thread.assigneeUserId : thread.confirmerUserId;
    if (!recipient || recipient === context.userId) return;
    const settings = await mailSettingsOf(tx, context.tenantId);
    await insertMailNotification(tx, {
      tenantId: context.tenantId, recipientId: recipient, kind, entityKey: thread.id,
      title: kind === 'assigned' ? 'メールが割り当てられました' : 'メールの確認依頼',
      body: thread.subject || '(件名なし)',
      payload: { mailApplicationId: applicationId, threadId: thread.id, kind },
      emailEnabled: settings.mailNotificationEnabled,
    });
  }

  async patchThread(context: TenantContext, applicationId: string, threadId: string, body: unknown) {
    const input = parseInput(threadPatchInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [thread] = await tx.select().from(mailThreads).where(and(
        eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, applicationId),
        eq(mailThreads.id, threadId)));
      if (!thread) throw new NotFoundException();
      const patch: Partial<typeof mailThreads.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (input.status !== undefined) { await this.assertStatus(tx, context.tenantId, applicationId, input.status); patch.status = input.status; }
      if (input.assigneeUserId !== undefined) {
        if (input.assigneeUserId) {
          const member = await this.member(tx, context.tenantId, input.assigneeUserId);
          if (!member || member.disabledAt) throw new BadRequestException({ code: 'mail_assignee_unknown', message: '担当者が見つかりません' });
        }
        patch.assigneeUserId = input.assigneeUserId;
      }
      if (input.confirmerUserId !== undefined) {
        if (input.confirmerUserId) {
          const member = await this.member(tx, context.tenantId, input.confirmerUserId);
          if (!member || member.disabledAt) throw new BadRequestException({ code: 'mail_confirmer_unknown', message: '確認者が見つかりません' });
        }
        patch.confirmerUserId = input.confirmerUserId;
      }
      if (input.urgency !== undefined) patch.urgency = input.urgency;
      if (input.warningAt !== undefined) patch.warningAt = input.warningAt;
      if (input.memo !== undefined) patch.memo = input.memo;
      if (input.folderId !== undefined) {
        const [folder] = await tx.select({ id: mailFolders.id }).from(mailFolders).where(and(
          eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
          eq(mailFolders.id, input.folderId)));
        if (!folder) throw new BadRequestException({ code: 'mail_folder_unknown', message: 'フォルダが見つかりません' });
        patch.folderId = input.folderId;
      }
      if (input.itemValues !== undefined) {
        patch.itemValues = await this.validateItemValues(tx, context.tenantId, applicationId,
          { ...thread.itemValues, ...input.itemValues });
      }
      const [row] = await tx.update(mailThreads).set(patch)
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, threadId))).returning();
      if (input.assigneeUserId !== undefined && input.assigneeUserId !== thread.assigneeUserId) {
        await this.notifyAssignment(tx, context, applicationId, row, 'assigned');
      }
      if (input.confirmerUserId !== undefined && input.confirmerUserId !== thread.confirmerUserId) {
        await this.notifyAssignment(tx, context, applicationId, row, 'confirmation');
      }
      await writeTenantAudit(tx, context, 'mail.thread.updated', 'mail_thread', threadId,
        { fields: Object.keys(input) });
      return this.threadView(row);
    });
  }

  async bulkThreads(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(bulkInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      if (input.status !== undefined) await this.assertStatus(tx, context.tenantId, applicationId, input.status);
      if (input.assigneeUserId) {
        const member = await this.member(tx, context.tenantId, input.assigneeUserId);
        if (!member || member.disabledAt) throw new BadRequestException({ code: 'mail_assignee_unknown', message: '担当者が見つかりません' });
      }
      if (input.folderId !== undefined) {
        const [folder] = await tx.select({ id: mailFolders.id }).from(mailFolders).where(and(
          eq(mailFolders.tenantId, context.tenantId), eq(mailFolders.applicationId, applicationId),
          eq(mailFolders.id, input.folderId)));
        if (!folder) throw new BadRequestException({ code: 'mail_folder_unknown', message: 'フォルダが見つかりません' });
      }
      const patch: Partial<typeof mailThreads.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (input.status !== undefined) patch.status = input.status;
      if (input.assigneeUserId !== undefined) patch.assigneeUserId = input.assigneeUserId;
      if (input.folderId !== undefined) patch.folderId = input.folderId;
      const rows = await tx.update(mailThreads).set(patch).where(and(
        eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, applicationId),
        inArray(mailThreads.id, input.threadIds))).returning();
      for (const row of rows) {
        if (input.assigneeUserId !== undefined) await this.notifyAssignment(tx, context, applicationId, row, 'assigned');
      }
      await writeTenantAudit(tx, context, 'mail.thread.bulk_updated', 'mail_application', applicationId,
        { count: rows.length });
      return { threads: rows.map((row) => this.threadView(row)) };
    });
  }

  /** Move threads to the trash folder (soft delete; purge is the worker's). */
  async trashThreads(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(bulkInput.pick({ threadIds: true }), body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const trash = await this.systemFolder(tx, context.tenantId, applicationId, 'trash');
      const rows = await tx.update(mailThreads)
        .set({ folderId: trash.id, updatedAt: new Date().toISOString() })
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, applicationId),
          inArray(mailThreads.id, input.threadIds))).returning({ id: mailThreads.id });
      await writeTenantAudit(tx, context, 'mail.thread.trashed', 'mail_application', applicationId, { count: rows.length });
      return { ok: true as const };
    });
  }

  /** Restore threads from trash back to the inbox folder. */
  async restoreThreads(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(bulkInput.pick({ threadIds: true }), body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const inbox = await this.systemFolder(tx, context.tenantId, applicationId, 'inbox');
      const rows = await tx.update(mailThreads).set({ folderId: inbox.id, updatedAt: new Date().toISOString() })
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, applicationId),
          inArray(mailThreads.id, input.threadIds))).returning({ id: mailThreads.id });
      await writeTenantAudit(tx, context, 'mail.thread.restored', 'mail_application', applicationId,
        { count: rows.length });
      return { ok: true as const };
    });
  }

  // -- compose / send ---------------------------------------------------------------

  private async loadAccount(tx: Tx, tenantId: string, applicationId: string, accountId: string) {
    const [account] = await tx.select().from(mailAccounts).where(and(
      eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.applicationId, applicationId),
      eq(mailAccounts.id, accountId)));
    if (!account) throw new NotFoundException();
    return account;
  }

  /** Persist a composed message row (draft or sent) + copy its attachments. */
  private async persistComposed(tx: Tx, context: TenantContext, application: typeof mailApplications.$inferSelect,
    account: typeof mailAccounts.$inferSelect, input: z.infer<typeof composeInput>,
    direction: 'draft' | 'out', messageId: string | null) {
    let thread: typeof mailThreads.$inferSelect | undefined;
    if (input.threadId) {
      [thread] = await tx.select().from(mailThreads).where(and(
        eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.applicationId, application.id),
        eq(mailThreads.id, input.threadId)));
      if (!thread) throw new NotFoundException();
    }
    const folder = await this.systemFolder(tx, context.tenantId, application.id,
      direction === 'draft' ? 'drafts' : 'sent');
    if (!thread) {
      [thread] = await tx.insert(mailThreads).values({
        tenantId: context.tenantId, applicationId: application.id, accountId: account.id,
        folderId: folder.id, subject: input.subject,
        subjectNormalized: normalizeMailSubject(input.subject),
        status: 'unprocessed', firstAt: new Date().toISOString(), lastAt: new Date().toISOString(),
        messageCount: 0,
      }).returning();
    }
    const [message] = await tx.insert(mailMessages).values({
      tenantId: context.tenantId, threadId: thread.id, accountId: account.id, direction,
      messageId, inReplyTo: input.inReplyTo ?? null, references: input.references ?? null,
      fromAddr: { address: account.address, ...(account.displayName ? { name: account.displayName } : {}) },
      toAddrs: input.to, ccAddrs: input.cc, subject: input.subject,
      bodyText: input.bodyText, bodyHtml: input.bodyHtml ?? null,
      sentAt: direction === 'out' ? new Date().toISOString() : null,
      createdBy: context.userId,
    }).returning();
    if (input.attachmentFileIds.length) {
      if (!application.attachmentsAllowed) {
        throw new BadRequestException({ code: 'mail_attachments_disabled', message: 'このメールアプリでは添付ファイルが無効です' });
      }
      const sources = await tx.select().from(mailMessageFiles).where(and(
        eq(mailMessageFiles.tenantId, context.tenantId),
        inArray(mailMessageFiles.id, input.attachmentFileIds), eq(mailMessageFiles.state, 'READY')));
      if (sources.length !== input.attachmentFileIds.length) {
        throw new BadRequestException({ code: 'mail_attachment_unknown', message: '添付ファイルが見つかりません' });
      }
      for (const source of sources) {
        const data = await this.storage.read(
          mailAttachmentKey(context.tenantId, application.id, source.id), source.sha256 ?? '');
        const [copy] = await tx.insert(mailMessageFiles).values({
          tenantId: context.tenantId, messageId: message.id, name: source.name,
          contentType: source.contentType, bytes: source.bytes, sha256: source.sha256, state: 'READY',
        }).returning();
        await this.storage.put(mailAttachmentKey(context.tenantId, application.id, copy.id), data);
      }
    }
    await tx.update(mailThreads).set({
      messageCount: thread.messageCount + 1, lastAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }).where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, thread.id)));
    return message;
  }

  async saveDraft(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(composeInput, body);
    return this.run(context, async (tx) => {
      // Brief section 6 (P2-4): saving a draft is an EDIT act, not send.
      const { application } = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const account = await this.loadAccount(tx, context.tenantId, applicationId, input.accountId);
      const message = await this.persistComposed(tx, context, application, account, input, 'draft', null);
      await writeTenantAudit(tx, context, 'mail.draft.created', 'mail_message', message.id,
        { accountId: account.id });
      const [view] = await this.messageViews(tx, context.tenantId, [message]);
      return view;
    });
  }

  async updateDraft(context: TenantContext, applicationId: string, messageId: string, body: unknown) {
    const input = parseInput(composeInput, body);
    return this.run(context, async (tx) => {
      const { application } = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      const [existing] = await tx.select().from(mailMessages).where(and(
        eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, messageId),
        eq(mailMessages.direction, 'draft')));
      if (!existing) throw new NotFoundException();
      const account = await this.loadAccount(tx, context.tenantId, applicationId, input.accountId);
      // Replace: drop the old draft row (its file rows cascade) and
      // persist anew in the same thread; the old bytes go with it.
      const oldFiles = await tx.select({ id: mailMessageFiles.id }).from(mailMessageFiles)
        .where(and(eq(mailMessageFiles.tenantId, context.tenantId),
          eq(mailMessageFiles.messageId, messageId)));
      for (const file of oldFiles) {
        await this.storage.remove(mailAttachmentKey(context.tenantId, applicationId, file.id));
      }
      await tx.delete(mailMessages).where(eq(mailMessages.id, messageId));
      const [thread] = await tx.select().from(mailThreads)
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, existing.threadId)));
      await tx.update(mailThreads).set({ messageCount: Math.max(0, thread.messageCount - 1) })
        .where(eq(mailThreads.id, thread.id));
      const message = await this.persistComposed(tx, context, application, account,
        { ...input, threadId: existing.threadId }, 'draft', null);
      await writeTenantAudit(tx, context, 'mail.draft.updated', 'mail_message', message.id,
        { accountId: account.id });
      const [view] = await this.messageViews(tx, context.tenantId, [message]);
      return view;
    });
  }

  async deleteDraft(context: TenantContext, applicationId: string, messageId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const [existing] = await tx.select().from(mailMessages).where(and(
        eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, messageId),
        eq(mailMessages.direction, 'draft')));
      if (!existing) throw new NotFoundException();
      const files = await tx.select({ id: mailMessageFiles.id }).from(mailMessageFiles)
        .where(and(eq(mailMessageFiles.tenantId, context.tenantId), eq(mailMessageFiles.messageId, messageId)));
      for (const file of files) await this.storage.remove(mailAttachmentKey(context.tenantId, applicationId, file.id));
      await tx.delete(mailMessages).where(eq(mailMessages.id, messageId));
      await writeTenantAudit(tx, context, 'mail.draft.deleted', 'mail_message', messageId, {});
      return { ok: true as const };
    });
  }

  /**
   * Send a composed message through the account's own SMTP server. The
   * platform relay is never a fallback: on failure the attempt lands in
   * mail_send_failures with the account id and the caller gets a 400.
   */
  async sendMessage(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(composeInput, body);
    const prepared = await this.run(context, async (tx) => {
      const { application } = await this.requireSend(tx, context, applicationId);
      const account = await this.loadAccount(tx, context.tenantId, applicationId, input.accountId);
      const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
      if (input.attachmentFileIds.length) {
        const sources = await tx.select().from(mailMessageFiles).where(and(
          eq(mailMessageFiles.tenantId, context.tenantId),
          inArray(mailMessageFiles.id, input.attachmentFileIds), eq(mailMessageFiles.state, 'READY')));
        if (sources.length !== input.attachmentFileIds.length) {
          throw new BadRequestException({ code: 'mail_attachment_unknown', message: '添付ファイルが見つかりません' });
        }
        for (const source of sources) {
          attachments.push({
            filename: source.name, contentType: source.contentType,
            content: await this.storage.read(mailAttachmentKey(context.tenantId, applicationId, source.id), source.sha256 ?? ''),
          });
        }
      }
      return { application, account, attachments };
    });
    const { account, attachments } = prepared;
    const messageId = `<${randomUUID()}@suzubase.local>`;
    const transport = tenantSmtpTransport({
      fromAddress: account.address, host: account.smtpHost, port: account.smtpPort,
      encryption: account.smtpEncryption, authEnabled: true, authUser: account.smtpAuthUser,
      password: decryptWebhookSecret(account.smtpCredentialCipher ?? account.imapCredentialCipher),
    });
    try {
      await transport.sendMail({
        from: account.displayName ? { name: account.displayName, address: account.address } : account.address,
        to: input.to.map((entry) => entry.name ? { name: entry.name, address: entry.address } : entry.address),
        cc: input.cc.map((entry) => entry.name ? { name: entry.name, address: entry.address } : entry.address),
        subject: input.subject, text: input.bodyText,
        ...(input.bodyHtml ? { html: input.bodyHtml } : {}),
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
        ...(input.references ? { references: input.references } : {}),
        attachments, messageId,
      });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await withTenantTransaction(context, async (tx) => {
        await tx.insert(mailSendFailures).values({
          tenantId: context.tenantId, notificationId: null, accountId: account.id,
          recipient: input.to.map((entry) => entry.address).join(', '),
          server: `${account.smtpHost}:${account.smtpPort}`, error: message,
        });
      });
      throw new BadRequestException({ code: 'mail_send_failed', message });
    } finally {
      transport.close();
    }
    return this.run(context, async (tx) => {
      const { application } = await this.requireSend(tx, context, applicationId);
      const freshAccount = await this.loadAccount(tx, context.tenantId, applicationId, input.accountId);
      const message = await this.persistComposed(tx, context, application, freshAccount, input, 'out', messageId);
      await writeTenantAudit(tx, context, 'mail.message.sent', 'mail_message', message.id,
        { accountId: account.id, to: input.to.map((entry) => entry.address) });
      const [view] = await this.messageViews(tx, context.tenantId, [message]);
      return view;
    });
  }

  /** Reply / forward / resend share the send path; the client composes
   * the quoted body and headers, the server only sends + persists. */
  async replyMessage(context: TenantContext, applicationId: string, messageId: string, body: unknown) {
    const input = parseInput(composeInput, body);
    return this.run(context, async (tx) => {
      await this.requireSend(tx, context, applicationId);
      const [original] = await tx.select().from(mailMessages).where(and(
        eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, messageId)));
      if (!original) throw new NotFoundException();
      return { threadId: original.threadId, messageId: original.messageId };
    }).then(async (origin) => this.sendMessage(context, applicationId, {
      ...input, threadId: origin.threadId,
      inReplyTo: input.inReplyTo ?? origin.messageId ?? undefined,
      references: input.references ?? [origin.messageId].filter(Boolean).join(' '),
    }));
  }

  // -- attachments ------------------------------------------------------------------

  /** Stage an attachment onto a draft message (raw binary body). */
  async stageAttachment(context: TenantContext, applicationId: string, messageId: string,
    name: string, contentType: string, data: Buffer) {
    return this.run(context, async (tx) => {
      // Staging an attachment onto a draft is draft editing (edit).
      const { application } = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      if (!application.attachmentsAllowed) {
        throw new BadRequestException({ code: 'mail_attachments_disabled', message: 'このメールアプリでは添付ファイルが無効です' });
      }
      const [message] = await tx.select().from(mailMessages).where(and(
        eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, messageId),
        eq(mailMessages.direction, 'draft')));
      if (!message) throw new NotFoundException();
      const [file] = await tx.insert(mailMessageFiles).values({
        tenantId: context.tenantId, messageId, name, contentType, bytes: data.length, state: 'READY',
      }).returning();
      const stored = await this.storage.put(mailAttachmentKey(context.tenantId, applicationId, file.id), data);
      await tx.update(mailMessageFiles).set({ sha256: stored.sha256 }).where(eq(mailMessageFiles.id, file.id));
      return { id: file.id, name: file.name, contentType: file.contentType, bytes: file.bytes, state: 'READY' as const };
    });
  }

  async downloadAttachment(context: TenantContext, applicationId: string, fileId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [file] = await tx.select().from(mailMessageFiles).where(and(
        eq(mailMessageFiles.tenantId, context.tenantId), eq(mailMessageFiles.id, fileId)));
      if (!file || file.state !== 'READY') throw new NotFoundException();
      const data = await this.storage.read(
        mailAttachmentKey(context.tenantId, applicationId, file.id), file.sha256 ?? '');
      return { name: file.name, contentType: file.contentType, data };
    });
  }

  async deleteAttachment(context: TenantContext, applicationId: string, fileId: string) {
    return this.run(context, async (tx) => {
      const { application } = await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      if (!application.keepAttachments) {
        throw new BadRequestException({ code: 'mail_attachment_locked', message: 'このメールアプリでは添付ファイルの削除が無効です' });
      }
      const [file] = await tx.select().from(mailMessageFiles).where(and(
        eq(mailMessageFiles.tenantId, context.tenantId), eq(mailMessageFiles.id, fileId)));
      if (!file) throw new NotFoundException();
      await this.storage.remove(mailAttachmentKey(context.tenantId, applicationId, file.id));
      await tx.update(mailMessageFiles)
        .set({ state: 'DELETED', deletedAt: new Date().toISOString() })
        .where(eq(mailMessageFiles.id, fileId));
      await writeTenantAudit(tx, context, 'mail.attachment.deleted', 'mail_message_file', fileId, {});
      return { ok: true as const };
    });
  }

  // -- CSV export ---------------------------------------------------------------------

  async exportCsv(context: TenantContext, applicationId: string, query: unknown): Promise<string> {
    const input = parseInput(threadListQuery, query);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const conditions = this.threadConditions(tx, context.tenantId, applicationId, input);
      const rows = await tx.select().from(mailThreads).where(and(...conditions))
        .orderBy(desc(mailThreads.lastAt), desc(mailThreads.id)).limit(MAX_CSV_ROWS);
      await writeTenantAudit(tx, context, 'mail.thread.exported', 'mail_application', applicationId,
        { count: rows.length });
      const defs = await tx.select().from(mailItemDefs)
        .where(and(eq(mailItemDefs.tenantId, context.tenantId), eq(mailItemDefs.applicationId, applicationId)))
        .orderBy(mailItemDefs.sort);
      const escape = (value: string) => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
      const header = ['subject', 'status', 'assignee', 'urgency', 'last_at', 'message_count',
        ...defs.map((def) => def.name)];
      const lines = [header.map(escape).join(',')];
      const memberNames = new Map<string, string>();
      for (const row of rows) {
        const cells = [row.subject, row.status, '', String(row.urgency), row.lastAt, String(row.messageCount)];
        if (row.assigneeUserId) {
          if (!memberNames.has(row.assigneeUserId)) {
            const [user] = await tx.select({ displayName: users.displayName, email: users.email })
              .from(users).where(and(eq(users.tenantId, context.tenantId), eq(users.id, row.assigneeUserId)));
            memberNames.set(row.assigneeUserId, user?.displayName ?? user?.email ?? row.assigneeUserId);
          }
          cells[2] = memberNames.get(row.assigneeUserId) ?? '';
        }
        for (const def of defs) {
          const value = row.itemValues[def.id];
          cells.push(value === null || value === undefined ? '' : Array.isArray(value) ? value.join('; ') : String(value));
        }
        lines.push(cells.map(escape).join(','));
      }
      return lines.join('\n');
    });
  }

  // -- pull logs ------------------------------------------------------------------------

  async listPullLogs(context: TenantContext, applicationId: string, query: unknown) {
    const input = parseInput(pullLogQuery, query);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const conditions = [eq(mailPullLogs.tenantId, context.tenantId)];
      if (input.accountId) {
        conditions.push(eq(mailPullLogs.accountId, input.accountId));
      } else {
        const accounts = await tx.select({ id: mailAccounts.id }).from(mailAccounts)
          .where(and(eq(mailAccounts.tenantId, context.tenantId), eq(mailAccounts.applicationId, applicationId)));
        conditions.push(inArray(mailPullLogs.accountId, accounts.map((row) => row.id)));
      }
      const rows = await tx.select().from(mailPullLogs).where(and(...conditions))
        .orderBy(desc(mailPullLogs.createdAt)).limit(input.limit);
      return { logs: rows.map((row) => ({
        id: row.id, accountId: row.accountId, kind: row.kind,
        uid: row.uid === null ? null : Number(row.uid), size: row.size === null ? null : Number(row.size),
        reason: row.reason, createdAt: row.createdAt,
      })) };
    });
  }

  // -- address book -----------------------------------------------------------------------

  async searchAddressBook(context: TenantContext, query: unknown) {
    const input = parseInput(addressBookQuery, query);
    return this.run(context, async (tx) => {
      const settings = await mailSettingsOf(tx, context.tenantId);
      if (!settings.addressBookAppId || !settings.addressBookNameFieldId || !settings.addressBookEmailFieldId) {
        return { entries: [] as { name: string; email: string }[] };
      }
      const grant = await this.appSchema.writable(tx, context, settings.addressBookAppId, 'view')
        .catch(() => null);
      if (!grant) return { entries: [] as { name: string; email: string }[] };
      const needle = `%${input.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = await tx.select({ data: records.data }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.appId, settings.addressBookAppId),
        sql`${records.deletedAt} IS NULL`,
        sql`(${records.data} ->> ${settings.addressBookNameFieldId} ILIKE ${needle}
          OR ${records.data} ->> ${settings.addressBookEmailFieldId} ILIKE ${needle})`,
      )).limit(20);
      const entries = rows.flatMap((row) => {
        const name = row.data[settings.addressBookNameFieldId!];
        const email = row.data[settings.addressBookEmailFieldId!];
        return typeof email === 'string' && email.includes('@')
          ? [{ name: typeof name === 'string' ? name : '', email }] : [];
      });
      return { entries };
    });
  }

  // -- transfer (mail -> record) ---------------------------------------------------

  private transferLogView(row: typeof mailTransferLogs.$inferSelect) {
    return {
      id: row.id, configId: row.configId, messageId: row.messageId, targetAppId: row.targetAppId,
      recordId: row.recordId, status: row.status, error: row.error, kind: row.kind,
      createdAt: row.createdAt,
    };
  }

  private assertMappingCompatible(source: MailTransferFieldMapping[number]['source'], fieldType: string) {
    const ok = source === 'attachments' ? fieldType === 'attachment'
      : source === 'receivedAt' ? ['datetime', 'date'].includes(fieldType)
      : source === 'mailUrl' ? ['text', 'multiline', 'url'].includes(fieldType)
      : source === 'from' ? ['text', 'multiline', 'email'].includes(fieldType)
      : ['text', 'multiline'].includes(fieldType);
    if (!ok) {
      throw new BadRequestException({
        code: 'mail_transfer_field_type',
        message: `転記元「${source}」はフィールド型「${fieldType}」へ転記できません`,
      });
    }
  }

  /** Brief 2.5 frozen mapping (P3-1): sender / recipient / CC values
   * land as the bare address, lowercased, comma-joined by the caller. */
  private formatAddress(entry: MailAddress): string {
    return entry.address.trim().toLowerCase();
  }

  /**
   * Execute one transfer (one message x N targets). Each target is
   * independent: attachment copies are uploaded first (the file
   * service's own transactions), then the record creation and the log
   * row commit together. A failure is logged per target and never
   * throws -- the caller (manual endpoint / auto engine) reports the
   * log rows. The record is created through persistCreate with source
   * 'mail', so the target app's create grant, field permissions,
   * required checks, numbering, history and notification rules all
   * apply exactly as for any other creation path.
   */
  async executeTransfer(context: TenantContext, applicationId: string, args: {
    messageId: string; targets: MailTransferTarget[]; kind: 'manual' | 'auto'; configId?: string | null;
  }) {
    const prepared = await this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const [message] = await tx.select().from(mailMessages).where(and(
        eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, args.messageId)));
      if (!message) throw new NotFoundException();
      const [thread] = await tx.select().from(mailThreads).where(and(
        eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, message.threadId)));
      if (!thread || thread.applicationId !== applicationId) throw new NotFoundException();
      const files = await tx.select().from(mailMessageFiles).where(and(
        eq(mailMessageFiles.tenantId, context.tenantId), eq(mailMessageFiles.messageId, message.id),
        eq(mailMessageFiles.state, 'READY')));
      return { message, thread, files };
    });
    const { message, thread, files } = prepared;
    const logs: (typeof mailTransferLogs.$inferSelect)[] = [];
    for (const target of args.targets) {
      let log: typeof mailTransferLogs.$inferSelect;
      try {
        // Phase 1: resolve the grant + validate the mapping.
        const data: RecordData = {};
        const attachmentIds: string[] = [];
        let wantsAttachments = false;
        await this.run(context, async (tx) => {
          const grant = await this.appSchema.writable(tx, context, target.appId, 'create');
          const byId = new Map(grant.fields.map((field) => [field.fieldId, field]));
          for (const entry of target.fieldMapping) {
            const field = byId.get(entry.targetFieldId);
            if (!field) {
              throw new BadRequestException({
                code: 'mail_transfer_field_unknown',
                message: `転記先フィールドが見つかりません: ${entry.targetFieldId}`,
              });
            }
            this.assertMappingCompatible(entry.source, field.type);
            if (entry.source === 'attachments') { wantsAttachments = true; continue; }
            const value = entry.source === 'receivedAt'
              ? (field.type === 'date'
                ? new Date(message.receivedAt ?? message.createdAt).toISOString().slice(0, 10)
                : new Date(message.receivedAt ?? message.createdAt).toISOString())
              : entry.source === 'subject' ? message.subject
              : entry.source === 'from' ? this.formatAddress(message.fromAddr)
              : entry.source === 'to' ? message.toAddrs.map((entry2) => this.formatAddress(entry2)).join(', ')
              : entry.source === 'cc' ? message.ccAddrs.map((entry2) => this.formatAddress(entry2)).join(', ')
              : entry.source === 'body' ? message.bodyText
              : `#/mail/${applicationId}/${thread.id}`;
            data[entry.targetFieldId] = value;
          }
          return grant;
        });
        // Phase 2: copy attachments into the target app (file service
        // enforces the app's own type/size policy; a refusal fails this
        // target before any record exists, so a retry stays clean).
        if (wantsAttachments) {
          for (const file of files) {
            const bytes = await this.storage.read(
              mailAttachmentKey(context.tenantId, applicationId, file.id), file.sha256 ?? '');
            const uploaded = await this.fileService.upload(context, target.appId,
              { name: file.name, type: file.contentType as never }, bytes);
            attachmentIds.push(uploaded.id);
          }
          for (const entry of target.fieldMapping) {
            if (entry.source === 'attachments') data[entry.targetFieldId] = JSON.stringify(attachmentIds);
          }
        }
        // Phase 3: create the record + write the success log atomically.
        log = await this.run(context, async (tx) => {
          const grant = await this.appSchema.writable(tx, context, target.appId, 'create');
          const record = await this.recordsService.persistCreate(
            tx, context, target.appId, data, grant, 'mail');
          const [row] = await tx.insert(mailTransferLogs).values({
            tenantId: context.tenantId, configId: args.configId ?? null, messageId: message.id,
            targetAppId: target.appId, recordId: record.id, status: 'succeeded', error: null,
            kind: args.kind, request: { fieldMapping: target.fieldMapping },
            actorUserId: context.userId,
          }).returning();
          // Brief 2.5 (P2-5): the created record's URL is written back
          // into the mail thread's memo, one line per transferred
          // target, so the mail side keeps the link.
          const recordUrl = `#/records/${target.appId}/${record.id}`;
          const [threadRow] = await tx.select({ memo: mailThreads.memo }).from(mailThreads)
            .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, thread.id)));
          if (threadRow) {
            const memo = threadRow.memo ? `${threadRow.memo}\n${recordUrl}` : recordUrl;
            await tx.update(mailThreads).set({ memo, updatedAt: new Date().toISOString() })
              .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, thread.id)));
          }
          await writeTenantAudit(tx, context, 'mail.transfer.executed', 'mail_message', message.id,
            { kind: args.kind, configId: args.configId ?? null, targetAppId: target.appId,
              recordId: record.id, status: 'succeeded' });
          return row;
        });
      } catch (error) {
        const detail = error instanceof HttpException
          ? JSON.stringify(error.getResponse())
          : (error instanceof Error ? error.message : String(error));
        const message2 = detail.slice(0, 500);
        log = await this.run(context, async (tx) => {
          const [row] = await tx.insert(mailTransferLogs).values({
            tenantId: context.tenantId, configId: args.configId ?? null, messageId: message.id,
            targetAppId: target.appId, recordId: null, status: 'failed', error: message2,
            kind: args.kind, request: { fieldMapping: target.fieldMapping },
            actorUserId: context.userId,
          }).returning();
          await writeTenantAudit(tx, context, 'mail.transfer.executed', 'mail_message', message.id,
            { kind: args.kind, configId: args.configId ?? null, targetAppId: target.appId,
              recordId: null, status: 'failed' });
          return row;
        });
        if (args.kind === 'auto') {
          await this.run(context, async (tx) => {
            const settings = await mailSettingsOf(tx, context.tenantId);
            await insertMailNotification(tx, {
              tenantId: context.tenantId, recipientId: context.userId, kind: 'transfer_failed',
              entityKey: log.id, title: 'メールの自動転記に失敗しました',
              body: `${message.subject || '(件名なし)'}: ${message2}`,
              payload: { mailApplicationId: applicationId, threadId: thread.id, kind: 'transfer_failed', logId: log.id },
              emailEnabled: settings.mailNotificationEnabled,
            });
          });
        }
      }
      logs.push(log);
    }
    return { logs: logs.map((row) => this.transferLogView(row)) };
  }

  async manualTransfer(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(manualTransferInput, body);
    await this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      return null;
    });
    const result = await this.executeTransfer(context, applicationId, {
      messageId: input.messageId, targets: input.targets, kind: 'manual', configId: null,
    });
    await this.run(context, async (tx) => {
      await writeTenantAudit(tx, context, 'mail.transfer.manual', 'mail_message', input.messageId,
        { targets: input.targets.map((target) => target.appId) });
      return null;
    });
    return result;
  }

  async listTransferLogs(context: TenantContext, applicationId: string, messageId?: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const conditions = [eq(mailTransferLogs.tenantId, context.tenantId)];
      if (messageId) {
        conditions.push(eq(mailTransferLogs.messageId, messageId));
      } else {
        const messages = await tx.select({ id: mailMessages.id }).from(mailMessages)
          .innerJoin(mailThreads, and(eq(mailThreads.tenantId, context.tenantId),
            eq(mailThreads.id, mailMessages.threadId)))
          .where(eq(mailThreads.applicationId, applicationId));
        conditions.push(inArray(mailTransferLogs.messageId, messages.map((row) => row.id)));
      }
      const rows = await tx.select().from(mailTransferLogs).where(and(...conditions))
        .orderBy(desc(mailTransferLogs.createdAt)).limit(200);
      return { logs: rows.map((row) => this.transferLogView(row)) };
    });
  }

  /** Retry a FAILED transfer log with its frozen request snapshot. */
  async retryTransfer(context: TenantContext, logId: string) {
    const snapshot = await this.run(context, async (tx) => {
      const [log] = await tx.select().from(mailTransferLogs).where(and(
        eq(mailTransferLogs.tenantId, context.tenantId), eq(mailTransferLogs.id, logId)));
      if (!log || log.status !== 'failed' || !log.request) throw new NotFoundException();
      const [message] = await tx.select({ threadId: mailMessages.threadId }).from(mailMessages)
        .where(and(eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.id, log.messageId)));
      if (!message) throw new NotFoundException();
      const [thread] = await tx.select({ applicationId: mailThreads.applicationId }).from(mailThreads)
        .where(and(eq(mailThreads.tenantId, context.tenantId), eq(mailThreads.id, message.threadId)));
      if (!thread) throw new NotFoundException();
      await this.requireLevel(tx, context, thread.applicationId, MAIL_LEVEL.edit);
      return { log, applicationId: thread.applicationId };
    });
    const request = snapshot.log.request;
    if (!request) throw new NotFoundException();
    return this.executeTransfer(context, snapshot.applicationId, {
      messageId: snapshot.log.messageId,
      targets: [{ appId: snapshot.log.targetAppId, fieldMapping: request.fieldMapping }],
      kind: snapshot.log.kind, configId: snapshot.log.configId,
    });
  }

  // -- transfer configs ---------------------------------------------------------------

  async listTransferConfigs(context: TenantContext, applicationId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.view);
      const rows = await tx.select().from(mailTransferConfigs)
        .where(and(eq(mailTransferConfigs.tenantId, context.tenantId),
          eq(mailTransferConfigs.applicationId, applicationId)))
        .orderBy(mailTransferConfigs.createdAt);
      return { configs: rows.map((row) => ({
        id: row.id, applicationId: row.applicationId, targets: row.targets,
        conditions: row.conditions, ownerUserId: row.ownerUserId, enabled: row.enabled,
      })) };
    });
  }

  private async validateTransferTargets(tx: Tx, context: TenantContext, targets: MailTransferTarget[]) {
    for (const target of targets) {
      const grant = await this.appSchema.writable(tx, context, target.appId, 'create');
      const byId = new Map(grant.fields.map((field) => [field.fieldId, field]));
      for (const entry of target.fieldMapping) {
        const field = byId.get(entry.targetFieldId);
        if (!field) {
          throw new BadRequestException({
            code: 'mail_transfer_field_unknown',
            message: `転記先フィールドが見つかりません: ${entry.targetFieldId}`,
          });
        }
        this.assertMappingCompatible(entry.source, field.type);
      }
    }
  }

  async createTransferConfig(context: TenantContext, applicationId: string, body: unknown) {
    const input = parseInput(transferConfigInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      await this.validateTransferTargets(tx, context, input.targets);
      const [row] = await tx.insert(mailTransferConfigs).values({
        tenantId: context.tenantId, applicationId, targets: input.targets,
        conditions: input.conditions, ownerUserId: context.userId, enabled: input.enabled,
      }).returning();
      await writeTenantAudit(tx, context, 'mail.transfer_config.created', 'mail_transfer_config',
        row.id, { enabled: row.enabled });
      return { id: row.id, applicationId: row.applicationId, targets: row.targets, conditions: row.conditions, ownerUserId: row.ownerUserId, enabled: row.enabled };
    });
  }

  async updateTransferConfig(context: TenantContext, applicationId: string, configId: string, body: unknown) {
    const input = parseInput(transferConfigInput, body);
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.edit);
      await this.validateTransferTargets(tx, context, input.targets);
      const [row] = await tx.update(mailTransferConfigs).set({
        targets: input.targets, conditions: input.conditions, enabled: input.enabled,
        updatedAt: new Date().toISOString(),
      }).where(and(eq(mailTransferConfigs.tenantId, context.tenantId),
        eq(mailTransferConfigs.applicationId, applicationId),
        eq(mailTransferConfigs.id, configId))).returning();
      if (!row) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.transfer_config.updated', 'mail_transfer_config',
        configId, { enabled: row.enabled });
      return { id: row.id, applicationId: row.applicationId, targets: row.targets, conditions: row.conditions, ownerUserId: row.ownerUserId, enabled: row.enabled };
    });
  }

  async deleteTransferConfig(context: TenantContext, applicationId: string, configId: string) {
    return this.run(context, async (tx) => {
      await this.requireLevel(tx, context, applicationId, MAIL_LEVEL.delete);
      const deleted = await tx.delete(mailTransferConfigs).where(and(
        eq(mailTransferConfigs.tenantId, context.tenantId),
        eq(mailTransferConfigs.applicationId, applicationId),
        eq(mailTransferConfigs.id, configId))).returning({ id: mailTransferConfigs.id });
      if (!deleted.length) throw new NotFoundException();
      await writeTenantAudit(tx, context, 'mail.transfer_config.deleted', 'mail_transfer_config',
        configId, {});
      return { ok: true as const };
    });
  }

  // -- record side (C11) -----------------------------------------------------------------

  /**
   * Record detail mail surface (brief 2.6, P2-7): three parts --
   * (1) mails transferred into this record, (2) the record's own
   * mail-address field values, and (3) the thread tree of every thread
   * with a message touching one of those addresses (the full message
   * list per thread, the touching messages marked). Mail applications
   * the caller cannot view contribute nothing.
   */
  async listRecordMail(context: TenantContext, recordId: string, query: unknown) {
    const input = parseInput(recordMailQuery, query);
    return this.run(context, async (tx) => {
      const grant = await this.appSchema.writable(tx, context, input.appId, 'view');
      const [record] = await tx.select({ data: records.data }).from(records).where(and(
        eq(records.tenantId, context.tenantId), eq(records.id, recordId),
        eq(records.appId, input.appId), sql`${records.deletedAt} IS NULL`));
      if (!record) throw new NotFoundException();
      const rows = await tx.select({
        log: mailTransferLogs, message: mailMessages, thread: mailThreads,
      }).from(mailTransferLogs)
        .innerJoin(mailMessages, and(eq(mailMessages.tenantId, context.tenantId),
          eq(mailMessages.id, mailTransferLogs.messageId)))
        .innerJoin(mailThreads, and(eq(mailThreads.tenantId, context.tenantId),
          eq(mailThreads.id, mailMessages.threadId)))
        .where(and(eq(mailTransferLogs.tenantId, context.tenantId),
          eq(mailTransferLogs.recordId, recordId), eq(mailTransferLogs.targetAppId, input.appId),
          eq(mailTransferLogs.status, 'succeeded')))
        .orderBy(desc(mailTransferLogs.createdAt));
      const items = [];
      for (const row of rows) {
        const level = await this.levelOf(tx, context, row.thread.applicationId);
        if (!(level & MAIL_LEVEL.view)) continue;
        items.push({
          messageId: row.message.id, threadId: row.thread.id, applicationId: row.thread.applicationId,
          subject: row.message.subject, from: row.message.fromAddr,
          receivedAt: row.message.receivedAt, transferredAt: row.log.createdAt,
        });
      }
      // The record's mail addresses: values of its email-type fields.
      const emailAddresses: string[] = [];
      for (const field of grant.fields) {
        if (field.type !== 'email') continue;
        const value = record.data[field.fieldId];
        if (typeof value === 'string' && value.includes('@')) {
          const normalized = value.trim().toLowerCase();
          if (normalized && !emailAddresses.includes(normalized)) emailAddresses.push(normalized);
        }
      }
      const threads: {
        threadId: string; applicationId: string; subject: string; status: string;
        messages: {
          messageId: string; direction: 'in' | 'out' | 'draft'; from: MailAddress;
          to: MailAddress[]; cc: MailAddress[]; subject: string;
          receivedAt: string | null; sentAt: string | null; matched: boolean;
        }[];
      }[] = [];
      if (emailAddresses.length) {
        const inList = sql.join(emailAddresses.map((value) => sql`${value}`), sql`, `);
        const matchedRows = await tx.select({ message: mailMessages, thread: mailThreads })
          .from(mailMessages)
          .innerJoin(mailThreads, and(eq(mailThreads.tenantId, context.tenantId),
            eq(mailThreads.id, mailMessages.threadId)))
          .where(and(eq(mailMessages.tenantId, context.tenantId),
            sql`(lower(${mailMessages.fromAddr} ->> 'address') IN (${inList})
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(${mailMessages.toAddrs}) AS entry
                WHERE lower(entry ->> 'address') IN (${inList}))
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(${mailMessages.ccAddrs}) AS entry
                WHERE lower(entry ->> 'address') IN (${inList})))`))
          .orderBy(mailMessages.createdAt);
        const matchedByThread = new Map<string, Set<string>>();
        const threadRows = new Map<string, typeof mailThreads.$inferSelect>();
        for (const row of matchedRows) {
          threadRows.set(row.thread.id, row.thread);
          const set = matchedByThread.get(row.thread.id) ?? new Set<string>();
          set.add(row.message.id);
          matchedByThread.set(row.thread.id, set);
        }
        for (const [threadId, thread] of threadRows) {
          const level = await this.levelOf(tx, context, thread.applicationId);
          if (!(level & MAIL_LEVEL.view)) continue;
          const messageRows = await tx.select().from(mailMessages).where(and(
            eq(mailMessages.tenantId, context.tenantId), eq(mailMessages.threadId, threadId)))
            .orderBy(mailMessages.createdAt);
          threads.push({
            threadId, applicationId: thread.applicationId, subject: thread.subject,
            status: thread.status,
            messages: messageRows.map((message) => ({
              messageId: message.id, direction: message.direction, from: message.fromAddr,
              to: message.toAddrs, cc: message.ccAddrs, subject: message.subject,
              receivedAt: message.receivedAt, sentAt: message.sentAt,
              matched: matchedByThread.get(threadId)?.has(message.id) ?? false,
            })),
          });
        }
        threads.sort((a, b) => a.threadId.localeCompare(b.threadId));
      }
      return { items, emailAddresses, threads };
    });
  }
}

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

@UseGuards(SessionGuard)
@Controller('mail')
export class MailSharingController {
  constructor(private readonly mail: MailSharingService) {}

  @Get('settings')
  settings(@AuthenticatedTenant() context: TenantContext) {
    return this.mail.getSettings(context);
  }

  @Put('settings')
  updateSettings(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.mail.updateSettings(context, body);
  }

  @Get('address-book')
  addressBook(@AuthenticatedTenant() context: TenantContext, @Query() query: unknown) {
    return this.mail.searchAddressBook(context, query);
  }

  @Get('applications')
  applications(@AuthenticatedTenant() context: TenantContext) {
    return this.mail.listApplications(context);
  }

  @Post('applications')
  createApplication(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.mail.createApplication(context, body);
  }

  @Put('applications/:applicationId')
  updateApplication(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.updateApplication(context, parseInput(identifier, applicationId), body);
  }

  @Delete('applications/:applicationId')
  deleteApplication(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string) {
    return this.mail.deleteApplication(context, parseInput(identifier, applicationId));
  }

  @Get('applications/:applicationId/accounts')
  accounts(@AuthenticatedTenant() context: TenantContext, @Param('applicationId') applicationId: string) {
    return this.mail.listAccounts(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/accounts')
  createAccount(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.createAccount(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/accounts/:accountId')
  updateAccount(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string,
    @Body() body: unknown) {
    return this.mail.updateAccount(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId), body);
  }

  @Delete('applications/:applicationId/accounts/:accountId')
  deleteAccount(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string) {
    return this.mail.deleteAccount(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId));
  }

  @Post('applications/:applicationId/accounts/:accountId/test-imap')
  testImap(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string) {
    return this.mail.testAccountConnection(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId), 'imap');
  }

  @Post('applications/:applicationId/accounts/:accountId/test-smtp')
  testSmtp(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string) {
    return this.mail.testAccountConnection(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId), 'smtp');
  }

  @Get('applications/:applicationId/folders')
  folders(@AuthenticatedTenant() context: TenantContext, @Param('applicationId') applicationId: string) {
    return this.mail.listFolders(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/folders')
  createFolder(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.createFolder(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/folders/:folderId')
  renameFolder(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('folderId') folderId: string,
    @Body() body: unknown) {
    return this.mail.renameFolder(context, parseInput(identifier, applicationId),
      parseInput(identifier, folderId), body);
  }

  @Delete('applications/:applicationId/folders/:folderId')
  deleteFolder(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('folderId') folderId: string) {
    return this.mail.deleteFolder(context, parseInput(identifier, applicationId),
      parseInput(identifier, folderId));
  }

  @Get('applications/:applicationId/item-defs')
  itemDefs(@AuthenticatedTenant() context: TenantContext, @Param('applicationId') applicationId: string) {
    return this.mail.listItemDefs(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/item-defs')
  createItemDef(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.createItemDef(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/item-defs/:itemDefId')
  updateItemDef(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('itemDefId') itemDefId: string,
    @Body() body: unknown) {
    return this.mail.updateItemDef(context, parseInput(identifier, applicationId),
      parseInput(identifier, itemDefId), body);
  }

  @Delete('applications/:applicationId/item-defs/:itemDefId')
  deleteItemDef(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('itemDefId') itemDefId: string) {
    return this.mail.deleteItemDef(context, parseInput(identifier, applicationId),
      parseInput(identifier, itemDefId));
  }

  @Get('applications/:applicationId/sort-rules')
  sortRules(@AuthenticatedTenant() context: TenantContext, @Param('applicationId') applicationId: string) {
    return this.mail.listSortRules(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/sort-rules')
  createSortRule(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.createSortRule(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/sort-rules/:ruleId')
  updateSortRule(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('ruleId') ruleId: string,
    @Body() body: unknown) {
    return this.mail.updateSortRule(context, parseInput(identifier, applicationId),
      parseInput(identifier, ruleId), body);
  }

  @Delete('applications/:applicationId/sort-rules/:ruleId')
  deleteSortRule(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('ruleId') ruleId: string) {
    return this.mail.deleteSortRule(context, parseInput(identifier, applicationId),
      parseInput(identifier, ruleId));
  }

  @Get('applications/:applicationId/grants')
  grants(@AuthenticatedTenant() context: TenantContext, @Param('applicationId') applicationId: string) {
    return this.mail.listGrants(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/grants')
  upsertGrant(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.upsertGrant(context, parseInput(identifier, applicationId), body);
  }

  @Delete('applications/:applicationId/grants/:grantId')
  deleteGrant(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('grantId') grantId: string) {
    return this.mail.deleteGrant(context, parseInput(identifier, applicationId),
      parseInput(identifier, grantId));
  }

  @Get('applications/:applicationId/signatures/:accountId')
  signature(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string) {
    return this.mail.getSignature(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId));
  }

  @Put('applications/:applicationId/signatures/:accountId')
  putSignature(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('accountId') accountId: string,
    @Body() body: unknown) {
    return this.mail.putSignature(context, parseInput(identifier, applicationId),
      parseInput(identifier, accountId), body);
  }

  @Get('applications/:applicationId/threads')
  threads(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Query() query: unknown) {
    return this.mail.listThreads(context, parseInput(identifier, applicationId), query);
  }

  @Get('applications/:applicationId/threads/:threadId')
  thread(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('threadId') threadId: string) {
    return this.mail.getThread(context, parseInput(identifier, applicationId),
      parseInput(identifier, threadId));
  }

  @Patch('applications/:applicationId/threads/:threadId')
  patchThread(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('threadId') threadId: string,
    @Body() body: unknown) {
    return this.mail.patchThread(context, parseInput(identifier, applicationId),
      parseInput(identifier, threadId), body);
  }

  @Post('applications/:applicationId/threads/bulk')
  bulkThreads(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.bulkThreads(context, parseInput(identifier, applicationId), body);
  }

  @Post('applications/:applicationId/threads/trash')
  trashThreads(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.trashThreads(context, parseInput(identifier, applicationId), body);
  }

  @Post('applications/:applicationId/threads/restore')
  restoreThreads(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.restoreThreads(context, parseInput(identifier, applicationId), body);
  }

  @Post('applications/:applicationId/drafts')
  createDraft(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.saveDraft(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/drafts/:messageId')
  updateDraft(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('messageId') messageId: string,
    @Body() body: unknown) {
    return this.mail.updateDraft(context, parseInput(identifier, applicationId),
      parseInput(identifier, messageId), body);
  }

  @Delete('applications/:applicationId/drafts/:messageId')
  deleteDraft(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('messageId') messageId: string) {
    return this.mail.deleteDraft(context, parseInput(identifier, applicationId),
      parseInput(identifier, messageId));
  }

  @Post('applications/:applicationId/drafts/:messageId/attachments')
  stageAttachment(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('messageId') messageId: string,
    @Query() query: unknown, @Body() body: Buffer) {
    const parsed = parseInput(z.strictObject({
      name: z.string().min(1).max(240), type: z.string().min(1).max(200),
    }), query);
    return this.mail.stageAttachment(context, parseInput(identifier, applicationId),
      parseInput(identifier, messageId), parsed.name, parsed.type, body);
  }

  @Post('applications/:applicationId/messages/send')
  send(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.sendMessage(context, parseInput(identifier, applicationId), body);
  }

  @Post('applications/:applicationId/messages/:messageId/reply')
  reply(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('messageId') messageId: string,
    @Body() body: unknown) {
    return this.mail.replyMessage(context, parseInput(identifier, applicationId),
      parseInput(identifier, messageId), body);
  }

  @Get('applications/:applicationId/files/:fileId')
  async downloadFile(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('fileId') fileId: string) {
    const file = await this.mail.downloadAttachment(context,
      parseInput(identifier, applicationId), parseInput(identifier, fileId));
    return new StreamableFile(file.data, {
      type: file.contentType, length: file.data.length,
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    });
  }

  @Delete('applications/:applicationId/files/:fileId')
  deleteFile(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('fileId') fileId: string) {
    return this.mail.deleteAttachment(context, parseInput(identifier, applicationId),
      parseInput(identifier, fileId));
  }

  @Get('applications/:applicationId/export.csv')
  async exportCsv(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Query() query: unknown) {
    const csv = await this.mail.exportCsv(context, parseInput(identifier, applicationId), query);
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="mail-export.csv"`,
    });
  }

  @Get('applications/:applicationId/pull-logs')
  pullLogs(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Query() query: unknown) {
    return this.mail.listPullLogs(context, parseInput(identifier, applicationId), query);
  }

  @Get('applications/:applicationId/transfer-configs')
  transferConfigs(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string) {
    return this.mail.listTransferConfigs(context, parseInput(identifier, applicationId));
  }

  @Post('applications/:applicationId/transfer-configs')
  createTransferConfig(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.createTransferConfig(context, parseInput(identifier, applicationId), body);
  }

  @Put('applications/:applicationId/transfer-configs/:configId')
  updateTransferConfig(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('configId') configId: string,
    @Body() body: unknown) {
    return this.mail.updateTransferConfig(context, parseInput(identifier, applicationId),
      parseInput(identifier, configId), body);
  }

  @Delete('applications/:applicationId/transfer-configs/:configId')
  deleteTransferConfig(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Param('configId') configId: string) {
    return this.mail.deleteTransferConfig(context, parseInput(identifier, applicationId),
      parseInput(identifier, configId));
  }

  @Post('applications/:applicationId/transfers')
  manualTransfer(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Body() body: unknown) {
    return this.mail.manualTransfer(context, parseInput(identifier, applicationId), body);
  }

  @Get('applications/:applicationId/transfer-logs')
  transferLogs(@AuthenticatedTenant() context: TenantContext,
    @Param('applicationId') applicationId: string, @Query() query: unknown) {
    const parsed = parseInput(z.strictObject({ messageId: identifier.optional() }), query);
    return this.mail.listTransferLogs(context, parseInput(identifier, applicationId), parsed.messageId);
  }

  @Post('transfer-logs/:logId/retry')
  retryTransfer(@AuthenticatedTenant() context: TenantContext, @Param('logId') logId: string) {
    return this.mail.retryTransfer(context, parseInput(identifier, logId));
  }
}

@UseGuards(SessionGuard)
@Controller('records')
export class MailRecordController {
  constructor(private readonly mail: MailSharingService) {}

  @Get(':recordId/mail')
  recordMail(@AuthenticatedTenant() context: TenantContext,
    @Param('recordId') recordId: string, @Query() query: unknown) {
    return this.mail.listRecordMail(context, parseInput(identifier, recordId), query);
  }
}
