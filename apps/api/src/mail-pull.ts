// J4 (X-O1 mail sharing): the worker-side IMAP pull engine and mail
// maintenance. Pulling is strictly read-only against the mailbox:
// messages are fetched by UID increment from INBOX, the server copy is
// never modified or deleted. One account is pulled at most once per
// five minutes (last_pull_at gate); a message larger than 100 MB is
// skipped and recorded in the pull log (brief 2.2); when the tenant's
// stored message count reaches the configured cap, pulling stops and
// the tenant administrators are notified (brief 2.2). Trash threads
// are purged after the configured retention (brief 2.6).
//
// After each account pull commits, enabled auto-transfer configs run
// for the new messages (as their owner); failures land in
// mail_transfer_logs and notify the owner -- they never block pulling.
// One cycle fetches at most 200 messages per account (brief section
// 5); the rest waits for the next cycle. Freshly stored messages also
// raise new-arrival notifications for the application's viewers
// (brief section 7).
import { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import {
  and, desc, eq, inArray, isNull, lt, mailAccounts, mailApplicationGrants, mailApplications,
  mailFolders, mailMessages, mailMessageFiles, mailPullLogs, mailSortRules, mailThreads,
  mailTransferConfigs, groupMembers,
  sql, tenantMembers, withTenantTransaction,
  type MailAddress, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { decryptWebhookSecret } from './automation-webhook';
import { ExternalDataService } from './external-apps';
import { FeatureGateService } from './feature-gates';
import { FileService } from './files';
import { NotificationPlanner } from './notification-planner';
import { RecordQueryService } from './record-query';
import { RecordService } from './records';
import { localAttachmentStorage, mailAttachmentKey, mailRawKey } from './storage';
import { writeTenantAudit } from './tenant-audit';
import {
  MAIL_GATE, insertMailNotification, mailSettingsOf, mailSortMatches, normalizeMailSubject,
  MailSharingService,
} from './mail-sharing';

const PULL_INTERVAL_MS = 5 * 60 * 1000;
const MAX_MESSAGE_BYTES = 100 * 1024 * 1024;
// Brief section 5 (P2-2): one pull cycle fetches at most 200 messages;
// the UID cursor only advances over stored messages, so the remainder
// is picked up by the next cycle -- nothing is skipped or lost.
const MAX_PULL_PER_CYCLE = 200;
const storage = localAttachmentStorage();

type AccountRow = typeof mailAccounts.$inferSelect;
type PullFailureKind = 'auth' | 'connection' | 'tls' | 'other';

export function classifyMailPullError(error: unknown): PullFailureKind {
  const shaped = error as {
    code?: string; authenticationFailed?: boolean; serverResponseCode?: string;
    response?: string; serverResponse?: string;
  } | null;
  const code = shaped?.code ?? '';
  const message = [
    error instanceof Error ? error.message : String(error),
    shaped?.response ?? '', shaped?.serverResponse ?? '',
  ].join(' ');
  if (shaped?.authenticationFailed || shaped?.serverResponseCode === 'AUTHENTICATIONFAILED'
    || /auth|login|credentials/i.test(message) || code === 'AUTHENTICATIONFAILED' || code === 'EAUTH') return 'auth';
  if (/certificate|tls|ssl|self.signed/i.test(message) || code.startsWith('ERR_TLS') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') return 'tls';
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ECONNECTION', 'ESOCKET'].includes(code) || /connect|socket|timeout/i.test(message)) return 'connection';
  return 'other';
}

function imapClient(account: AccountRow, password: string) {
  return new ImapFlow({
    host: account.imapHost, port: account.imapPort,
    secure: account.imapEncryption === 'ssl',
    auth: { user: account.imapAuthUser, pass: password },
    logger: false,
    tls: { rejectUnauthorized: true },
    ...(account.imapEncryption === 'plain' ? { disableSTARTTLS: true } : {}),
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
  });
}

/** Connection test used by the account settings surface. */
export async function testImapConnection(account: AccountRow): Promise<void> {
  const client = imapClient(account, decryptWebhookSecret(account.imapCredentialCipher));
  try {
    await client.connect();
    await client.logout();
  } catch (error) {
    try { client.close(); } catch { /* already closed */ }
    throw error;
  }
}

function addressList(input: AddressObject | AddressObject[] | undefined): MailAddress[] {
  if (!input) return [];
  const objects = Array.isArray(input) ? input : [input];
  const out: MailAddress[] = [];
  for (const object of objects) {
    for (const value of object.value ?? []) {
      if (value.address) out.push({ address: value.address, ...(value.name ? { name: value.name } : {}) });
    }
  }
  return out;
}

function referenceIds(parsed: ParsedMail): string[] {
  const refs = typeof parsed.references === 'string'
    ? parsed.references.split(/\s+/).filter(Boolean)
    : (parsed.references ?? []);
  return [...refs, ...(parsed.inReplyTo ? [parsed.inReplyTo] : [])]
    .map((value) => value.trim()).filter(Boolean);
}

interface PulledMessage {
  uid: number;
  message: typeof mailMessages.$inferSelect;
  thread: typeof mailThreads.$inferSelect;
}

/** Apply the application's sort rules to a freshly stored thread. */
async function applySortRules(context: TenantContext, tx: TenantTransaction, tenantId: string,
  applicationId: string, thread: typeof mailThreads.$inferSelect,
  message: typeof mailMessages.$inferSelect) {
  const rules = await tx.select().from(mailSortRules).where(and(
    eq(mailSortRules.tenantId, tenantId), eq(mailSortRules.applicationId, applicationId),
    eq(mailSortRules.enabled, true))).orderBy(mailSortRules.sort, mailSortRules.createdAt);
  if (!rules.length) return thread;
  const view = {
    fromText: `${message.fromAddr.name ?? ''} ${message.fromAddr.address}`,
    toText: message.toAddrs.map((entry) => `${entry.name ?? ''} ${entry.address}`).join(' '),
    subject: message.subject, bodyText: message.bodyText,
  };
  for (const rule of rules) {
    if (!mailSortMatches(rule.conditions, view)) continue;
    const patch: Partial<typeof mailThreads.$inferInsert> = { updatedAt: new Date().toISOString() };
    if (rule.actions.folderId) patch.folderId = rule.actions.folderId;
    if (rule.actions.status) patch.status = rule.actions.status;
    if (rule.actions.assigneeUserId !== undefined) patch.assigneeUserId = rule.actions.assigneeUserId;
    if (rule.actions.itemValues) patch.itemValues = { ...thread.itemValues, ...rule.actions.itemValues };
    const [updated] = await tx.update(mailThreads).set(patch)
      .where(and(eq(mailThreads.tenantId, tenantId), eq(mailThreads.id, thread.id))).returning();
    // Brief section 7 (P2-6): an automatic sort execution is audited
    // (actor is the worker's system context).
    await writeTenantAudit(tx, context, 'mail.sort.applied', 'mail_thread', thread.id,
      { ruleId: rule.id, applicationId });
    return updated;
  }
  return thread;
}

/** Store one parsed message (its own transaction) and advance the cursor. */
async function storePulledMessage(context: TenantContext, account: AccountRow,
  application: typeof mailApplications.$inferSelect, uid: number, raw: Buffer,
  parsed: ParsedMail): Promise<PulledMessage> {
  const tenantId = context.tenantId;
  return withTenantTransaction(context, async (tx) => {
    const [existing] = await tx.select({ id: mailMessages.id }).from(mailMessages).where(and(
      eq(mailMessages.tenantId, tenantId), eq(mailMessages.accountId, account.id),
      eq(mailMessages.uid, BigInt(uid))));
    if (existing) {
      await tx.update(mailAccounts).set({ lastUid: BigInt(uid) })
        .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
      throw new Error('mail-pull-duplicate');
    }
    const [inbox] = await tx.select().from(mailFolders).where(and(
      eq(mailFolders.tenantId, tenantId), eq(mailFolders.applicationId, application.id),
      eq(mailFolders.systemKey, 'inbox')));
    // Thread resolution: References / In-Reply-To chain first, then the
    // normalized-subject fallback within the same account.
    let thread: typeof mailThreads.$inferSelect | undefined;
    for (const parentId of referenceIds(parsed)) {
      const [parent] = await tx.select({ threadId: mailMessages.threadId }).from(mailMessages)
        .innerJoin(mailThreads, and(eq(mailThreads.tenantId, tenantId),
          eq(mailThreads.id, mailMessages.threadId)))
        .where(and(eq(mailMessages.tenantId, tenantId), eq(mailMessages.messageId, parentId),
          eq(mailThreads.applicationId, application.id)));
      if (parent) {
        [thread] = await tx.select().from(mailThreads).where(and(
          eq(mailThreads.tenantId, tenantId), eq(mailThreads.id, parent.threadId)));
        if (thread) break;
      }
    }
    const receivedAt = (parsed.date ?? new Date()).toISOString();
    const subject = parsed.subject ?? '';
    if (!thread) {
      const normalized = normalizeMailSubject(subject);
      if (normalized) {
        const [candidate] = await tx.select().from(mailThreads).where(and(
          eq(mailThreads.tenantId, tenantId), eq(mailThreads.applicationId, application.id),
          eq(mailThreads.accountId, account.id), eq(mailThreads.subjectNormalized, normalized)))
          .orderBy(desc(mailThreads.lastAt)).limit(1);
        if (candidate) thread = candidate;
      }
    }
    if (!thread) {
      [thread] = await tx.insert(mailThreads).values({
        tenantId, applicationId: application.id, accountId: account.id, folderId: inbox.id,
        subject, subjectNormalized: normalizeMailSubject(subject), status: 'unprocessed',
        firstAt: receivedAt, lastAt: receivedAt, messageCount: 0,
      }).returning();
    }
    const fromList = addressList(parsed.from);
    const [message] = await tx.insert(mailMessages).values({
      tenantId, threadId: thread.id, accountId: account.id, direction: 'in',
      uid: BigInt(uid), messageId: parsed.messageId ?? null,
      inReplyTo: parsed.inReplyTo ?? null,
      references: referenceIds(parsed).join(' ') || null,
      fromAddr: fromList[0] ?? { address: '' }, toAddrs: addressList(parsed.to),
      ccAddrs: addressList(parsed.cc), subject,
      bodyText: parsed.text ?? '', bodyHtml: typeof parsed.html === 'string' ? parsed.html : null,
      sentAt: receivedAt, receivedAt,
    }).returning();
    await storage.put(mailRawKey(tenantId, application.id, message.id), raw);
    await tx.update(mailMessages).set({ rawRef: mailRawKey(tenantId, application.id, message.id) })
      .where(and(eq(mailMessages.tenantId, tenantId), eq(mailMessages.id, message.id)));
    for (const attachment of parsed.attachments ?? []) {
      const [file] = await tx.insert(mailMessageFiles).values({
        tenantId, messageId: message.id, name: attachment.filename ?? 'attachment',
        contentType: attachment.contentType ?? 'application/octet-stream',
        bytes: attachment.size ?? attachment.content.length, state: 'READY',
      }).returning();
      const stored = await storage.put(mailAttachmentKey(tenantId, application.id, file.id), attachment.content);
      await tx.update(mailMessageFiles).set({ sha256: stored.sha256 })
        .where(and(eq(mailMessageFiles.tenantId, tenantId), eq(mailMessageFiles.id, file.id)));
    }
    const [updatedThread] = await tx.update(mailThreads).set({
      messageCount: thread.messageCount + 1,
      firstAt: thread.messageCount === 0 ? receivedAt : thread.firstAt,
      lastAt: receivedAt > thread.lastAt ? receivedAt : thread.lastAt,
      updatedAt: new Date().toISOString(),
    }).where(and(eq(mailThreads.tenantId, tenantId), eq(mailThreads.id, thread.id))).returning();
    const sorted = await applySortRules(context, tx, tenantId, application.id, updatedThread, message);
    await tx.update(mailAccounts).set({ lastUid: BigInt(uid) })
      .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
    return { uid, message, thread: sorted };
  });
}

async function pullAccount(context: TenantContext, account: AccountRow,
  application: typeof mailApplications.$inferSelect): Promise<PulledMessage[]> {
  const tenantId = context.tenantId;
  const pulled: PulledMessage[] = [];
  const client = imapClient(account, decryptWebhookSecret(account.imapCredentialCipher));
  let failure: { kind: PullFailureKind; message: string } | undefined;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mailbox = client.mailbox;
      const uidValidity = mailbox ? String(mailbox.uidValidity) : null;
      let lastUid = Number(account.lastUid);
      if (uidValidity && account.uidValidity && uidValidity !== account.uidValidity) {
        lastUid = 0;
        await withTenantTransaction(context, async (tx) => {
          await tx.update(mailAccounts).set({ uidValidity, lastUid: 0n })
            .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
          await tx.insert(mailPullLogs).values({
            tenantId, accountId: account.id, kind: 'info', uid: null, size: null,
            reason: 'UIDVALIDITY が変わったため、カーソルをリセットしました',
          });
        });
      } else if (uidValidity && !account.uidValidity) {
        await withTenantTransaction(context, async (tx) => {
          await tx.update(mailAccounts).set({ uidValidity })
            .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
        });
      }
      if (mailbox && mailbox.exists > 0) {
        for await (const fetched of client.fetch(`${lastUid + 1}:${lastUid + MAX_PULL_PER_CYCLE}`, { uid: true, source: true }, { uid: true })) {
          const uid = fetched.uid;
          const raw = fetched.source;
          if (!raw) continue;
          if (raw.length > MAX_MESSAGE_BYTES) {
            await withTenantTransaction(context, async (tx) => {
              await tx.insert(mailPullLogs).values({
                tenantId, accountId: account.id, kind: 'oversize', uid: BigInt(uid),
                size: BigInt(raw.length), reason: '100MB を超えるため取り込みをスキップしました',
              });
              await tx.update(mailAccounts).set({ lastUid: BigInt(uid) })
                .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
            });
            continue;
          }
          try {
            const parsed = await simpleParser(raw);
            pulled.push(await storePulledMessage(context, account, application, uid, raw, parsed));
          } catch (error) {
            if (error instanceof Error && error.message === 'mail-pull-duplicate') continue;
            const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
            await withTenantTransaction(context, async (tx) => {
              await tx.insert(mailPullLogs).values({
                tenantId, accountId: account.id, kind: 'error', uid: BigInt(uid),
                size: BigInt(raw.length), reason,
              });
              await tx.update(mailAccounts).set({ lastUid: BigInt(uid) })
                .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
            });
          }
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (error) {
    failure = {
      kind: classifyMailPullError(error),
      message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    };
    try { client.close(); } catch { /* already closed */ }
  }
  const now = new Date().toISOString();
  if (failure) {
    const streak = await withTenantTransaction(context, async (tx) => {
      const [row] = await tx.select({ failStreak: mailAccounts.failStreak }).from(mailAccounts)
        .where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
      const next = (row?.failStreak ?? 0) + 1;
      await tx.update(mailAccounts).set({
        lastPullAt: now, lastPullStatus: failure!.kind, failStreak: next, updatedAt: now,
      }).where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
      await tx.insert(mailPullLogs).values({
        tenantId, accountId: account.id, kind: 'error', uid: null, size: null,
        reason: failure!.message,
      });
      return next;
    });
    if (streak === 3) {
      await withTenantTransaction(context, async (tx) => {
        const settings = await mailSettingsOf(tx, tenantId);
        const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
          .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.isAdmin, true)));
        for (const admin of admins) {
          await insertMailNotification(tx, {
            tenantId, recipientId: admin.userId, kind: 'pull_failed', entityKey: `${account.id}:streak3`,
            title: 'メール取り込みが連続で失敗しています',
            body: `${account.address}: ${failure!.message}`,
            payload: { mailApplicationId: application.id, kind: 'pull_failed', accountId: account.id },
            emailEnabled: settings.mailNotificationEnabled,
          });
        }
      });
    }
  } else {
    await withTenantTransaction(context, async (tx) => {
      await tx.update(mailAccounts).set({
        lastPullAt: now, lastPullStatus: 'ok', failStreak: 0, updatedAt: now,
      }).where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
    });
  }
  return pulled;
}

/** Auto-transfer for freshly pulled messages (owner context per config). */
async function runAutoTransfers(context: TenantContext, applicationId: string,
  pulled: PulledMessage[]) {
  if (!pulled.length) return;
  const authorization = new AuthorizationService();
  const schema = new AppSchemaService(authorization, new FeatureGateService());
  const planner = new NotificationPlanner(schema, authorization);
  const externalData = new ExternalDataService(schema, authorization);
  const recordsService = new RecordService(schema, authorization,
    new RecordQueryService(schema, authorization, externalData),
    new FileService(schema, authorization), planner, externalData, new FeatureGateService());
  const service = new MailSharingService(new FeatureGateService(), schema, recordsService,
    new FileService(schema, authorization));
  const configs = await withTenantTransaction(context, async (tx) => tx.select()
    .from(mailTransferConfigs).where(and(eq(mailTransferConfigs.tenantId, context.tenantId),
      eq(mailTransferConfigs.applicationId, applicationId), eq(mailTransferConfigs.enabled, true))));
  for (const entry of pulled) {
    const view = {
      fromText: `${entry.message.fromAddr.name ?? ''} ${entry.message.fromAddr.address}`,
      toText: entry.message.toAddrs.map((addr) => `${addr.name ?? ''} ${addr.address}`).join(' '),
      subject: entry.message.subject, bodyText: entry.message.bodyText,
    };
    for (const config of configs) {
      if (config.conditions) {
        const matched = config.conditions.groups.some((group) => mailSortMatches(group, view));
        if (!matched) continue;
      }
      const ownerContext: TenantContext = { tenantId: context.tenantId, userId: config.ownerUserId };
      await service.executeTransfer(ownerContext, applicationId, {
        messageId: entry.message.id, targets: config.targets, kind: 'auto', configId: config.id,
      });
    }
  }
}

/** Trash purge: threads in the trash folder past the retention vanish
 * with their messages, attachment bytes and raw MIME. */
async function purgeTrash(context: TenantContext, retentionDays: number) {
  const tenantId = context.tenantId;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const doomed = await withTenantTransaction(context, async (tx) => {
    const trashFolders = await tx.select({ id: mailFolders.id, applicationId: mailFolders.applicationId })
      .from(mailFolders).where(and(eq(mailFolders.tenantId, tenantId), eq(mailFolders.systemKey, 'trash')));
    if (!trashFolders.length) return [] as { threadId: string; applicationId: string }[];
    const rows = await tx.select({ id: mailThreads.id, applicationId: mailThreads.applicationId })
      .from(mailThreads).where(and(eq(mailThreads.tenantId, tenantId),
        inArray(mailThreads.folderId, trashFolders.map((folder) => folder.id)),
        lt(mailThreads.updatedAt, cutoff)));
    return rows.map((row) => ({ threadId: row.id, applicationId: row.applicationId }));
  });
  let purged = 0;
  for (const entry of doomed) {
    const files = await withTenantTransaction(context, async (tx) => {
      const messages = await tx.select({ id: mailMessages.id }).from(mailMessages)
        .where(and(eq(mailMessages.tenantId, tenantId), eq(mailMessages.threadId, entry.threadId)));
      const fileRows = messages.length
        ? await tx.select({ id: mailMessageFiles.id }).from(mailMessageFiles).where(and(
          eq(mailMessageFiles.tenantId, tenantId),
          inArray(mailMessageFiles.messageId, messages.map((message) => message.id))))
        : [];
      await tx.delete(mailThreads).where(and(
        eq(mailThreads.tenantId, tenantId), eq(mailThreads.id, entry.threadId)));
      // Brief section 7 (P2-6): the permanent purge is audited too.
      await writeTenantAudit(tx, context, 'mail.thread.purged', 'mail_thread', entry.threadId,
        { applicationId: entry.applicationId });
      return { messages: messages.map((message) => message.id), files: fileRows.map((file) => file.id) };
    });
    for (const fileId of files.files) {
      await storage.remove(mailAttachmentKey(tenantId, entry.applicationId, fileId));
    }
    for (const messageId of files.messages) {
      await storage.remove(mailRawKey(tenantId, entry.applicationId, messageId));
    }
    purged += 1;
  }
  return purged;
}

/**
 * New-arrival notifications (brief section 7, P2-9): every freshly
 * stored message notifies the members who can see the mail application
 * -- tenant administrators plus the holders of a view-level grant
 * (direct or via a group). insertMailNotification dedupes per
 * (kind, message, recipient), so a re-run never double-notifies.
 */
async function notifyNewMail(context: TenantContext,
  application: typeof mailApplications.$inferSelect, pulled: PulledMessage[]) {
  if (!pulled.length) return;
  const tenantId = context.tenantId;
  await withTenantTransaction(context, async (tx) => {
    const settings = await mailSettingsOf(tx, tenantId);
    const recipients = new Set<string>();
    const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.isAdmin, true),
        isNull(tenantMembers.disabledAt)));
    for (const admin of admins) recipients.add(admin.userId);
    const grants = await tx.select().from(mailApplicationGrants).where(and(
      eq(mailApplicationGrants.tenantId, tenantId),
      eq(mailApplicationGrants.applicationId, application.id)));
    for (const grant of grants) {
      if (!(grant.level & 1)) continue;
      if (grant.subjectType === 'user') {
        const [member] = await tx.select({ disabledAt: tenantMembers.disabledAt })
          .from(tenantMembers).where(and(eq(tenantMembers.tenantId, tenantId),
            eq(tenantMembers.userId, grant.subjectId)));
        if (member && !member.disabledAt) recipients.add(grant.subjectId);
      } else {
        const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers)
          .innerJoin(tenantMembers, and(eq(tenantMembers.tenantId, tenantId),
            eq(tenantMembers.userId, groupMembers.userId), isNull(tenantMembers.disabledAt)))
          .where(and(eq(groupMembers.tenantId, tenantId), eq(groupMembers.groupId, grant.subjectId)));
        for (const member of members) recipients.add(member.userId);
      }
    }
    for (const entry of pulled) {
      for (const recipientId of recipients) {
        await insertMailNotification(tx, {
          tenantId, recipientId, kind: 'new_mail', entityKey: entry.message.id,
          title: '新着メールが届きました',
          body: entry.message.subject || '(件名なし)',
          payload: { mailApplicationId: application.id, threadId: entry.thread.id,
            kind: 'new_mail', messageId: entry.message.id },
          emailEnabled: settings.mailNotificationEnabled,
        });
      }
    }
  });
}

export async function processMailPull(context: TenantContext) {
  const tenantId = context.tenantId;
  const gates = new FeatureGateService();
  const usable = await withTenantTransaction(context, async (tx) => gates.isUsable(tx, context, MAIL_GATE));
  if (!usable) return { pulled: 0, failedAccounts: 0, purgedTrash: 0, capped: false };
  const settings = await withTenantTransaction(context, async (tx) => mailSettingsOf(tx, tenantId));
  const accounts = await withTenantTransaction(context, async (tx) => {
    const rows = await tx.select({
      account: mailAccounts, application: mailApplications,
    }).from(mailAccounts).innerJoin(mailApplications, and(
      eq(mailApplications.tenantId, tenantId), eq(mailApplications.id, mailAccounts.applicationId)))
      .where(eq(mailAccounts.tenantId, tenantId));
    return rows;
  });
  // Storage cap (brief 2.2): at the cap, pulling stops and the tenant
  // administrators are notified once per day.
  const total = await withTenantTransaction(context, async (tx) => {
    const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
      .from(mailMessages).where(eq(mailMessages.tenantId, tenantId));
    return count;
  });
  const capped = total >= settings.storageCap;
  if (capped) {
    await withTenantTransaction(context, async (tx) => {
      const admins = await tx.select({ userId: tenantMembers.userId }).from(tenantMembers)
        .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.isAdmin, true)));
      const day = new Date().toISOString().slice(0, 10);
      for (const admin of admins) {
        await insertMailNotification(tx, {
          tenantId, recipientId: admin.userId, kind: 'storage_cap', entityKey: `cap:${day}`,
          title: 'メールの保存上限に達しました',
          body: `保存件数 ${total} / 上限 ${settings.storageCap}`,
          payload: { kind: 'storage_cap' },
          emailEnabled: settings.mailNotificationEnabled,
        });
      }
    });
  }
  let pulledCount = 0;
  let failedAccounts = 0;
  if (!capped) {
    for (const { account, application } of accounts) {
      if (account.lastPullAt
        && Date.now() - new Date(account.lastPullAt).getTime() < PULL_INTERVAL_MS) continue;
      const before = account.failStreak;
      const pulled = await pullAccount(context, account, application);
      pulledCount += pulled.length;
      const after = await withTenantTransaction(context, async (tx) => {
        const [row] = await tx.select({ failStreak: mailAccounts.failStreak, lastPullStatus: mailAccounts.lastPullStatus })
          .from(mailAccounts).where(and(eq(mailAccounts.tenantId, tenantId), eq(mailAccounts.id, account.id)));
        return row;
      });
      if (after?.lastPullStatus && after.lastPullStatus !== 'ok' && after.failStreak > before) failedAccounts += 1;
      if (pulled.length) {
        await runAutoTransfers(context, application.id, pulled);
        await notifyNewMail(context, application, pulled);
      }
    }
  }
  const purgedTrash = await purgeTrash(context, settings.trashRetentionDays);
  return { pulled: pulledCount, failedAccounts, purgedTrash, capped };
}
