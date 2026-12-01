import {
  and, apps, eq, fields, isNull, searchIndexOutbox, searchReprojectionTasks, sql,
  type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import type { FieldType } from '@suzubase/shared-types';
import { enqueueSearchEvent } from './search-projection';

export type ReprojectionReason =
  | 'schema-publish' | 'directory-user' | 'directory-organization' | 'directory-group'
  | 'tenant-timezone';

/**
 * Records (or raises) the live reprojection task for an app. The task's
 * targetSeq is the newest 'app' outbox event for the app in this
 * transaction: the indexer settles the task only once its consumed
 * watermark passes that seq, i.e. after the reprojection has actually
 * been applied. Callers must enqueue the app event BEFORE calling this
 * (schema publish already does; directory changes go through
 * requestDirectoryReprojection, which enqueues first).
 */
export async function recordReprojectionTask(
  tx: TenantTransaction, context: TenantContext, appId: string, reason: ReprojectionReason,
) {
  const [{ max }] = await tx.select({ max: sql<number>`COALESCE(MAX(${searchIndexOutbox.seq}), 0)::int` })
    .from(searchIndexOutbox).where(and(
      eq(searchIndexOutbox.tenantId, context.tenantId),
      eq(searchIndexOutbox.appId, appId), eq(searchIndexOutbox.kind, 'app'),
    ));
  const targetSeq = Number(max);
  if (!targetSeq) return;
  await tx.insert(searchReprojectionTasks).values({
    tenantId: context.tenantId, appId, reason, targetSeq,
  }).onConflictDoUpdate({
    target: [searchReprojectionTasks.tenantId, searchReprojectionTasks.appId],
    targetWhere: sql`${searchReprojectionTasks.status} = 'PENDING'`,
    set: {
      targetSeq: sql`GREATEST(${searchReprojectionTasks.targetSeq}, ${targetSeq})`,
      reason, updatedAt: sql`now()`,
    },
  });
}

/**
 * Enqueue an app reprojection for every active app that carries a
 * field of the given type, and record the tracking task for each.
 * Over-inclusive by design (the fields scan spans schema versions);
 * reprojection is idempotent.
 */
export async function requestFieldTypeReprojection(
  tx: TenantTransaction, context: TenantContext,
  fieldType: FieldType, reason: ReprojectionReason,
) {
  const rows = await tx.selectDistinct({ appId: fields.appId }).from(fields)
    .innerJoin(apps, and(eq(apps.tenantId, fields.tenantId), eq(apps.id, fields.appId)))
    .where(and(
      eq(fields.tenantId, context.tenantId), eq(fields.type, fieldType),
      isNull(apps.deletedAt), eq(apps.activationState, 'active'),
    ));
  for (const { appId } of rows) {
    await enqueueSearchEvent(tx, context.tenantId, 'app', appId);
    await recordReprojectionTask(tx, context, appId, reason);
  }
  return rows.length;
}

/**
 * A directory display-name change (user / organization / group) alters
 * projected search text without touching any record, so nothing else
 * would ever refresh the index.
 */
export async function requestDirectoryReprojection(
  tx: TenantTransaction, context: TenantContext,
  fieldType: Extract<FieldType, 'user' | 'organization' | 'group'>, reason: ReprojectionReason,
) {
  return requestFieldTypeReprojection(tx, context, fieldType, reason);
}
