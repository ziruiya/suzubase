import { mapFormulaReferences } from './formula';
import { fieldContract } from '@suzubase/shared-types';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, apps, appVersions, eq, indexNumericPattern, groupMembers, guestMemberships, isNull, memberGroups, or, organizations,
  permissionAudit, records, spaceMembers, spaces, sql, tenantMembers, tenants, TenantContext, TenantTransaction,
} from '@suzubase/db';
import {
  AclConfiguration, AclSubject, AppAction, appActions, DirectorySubject, fieldActions, FieldAction,
  RecordAction, recordActions, RecordSubject, ViewCondition, multiOptionFieldTypes, FieldType, type FieldDefinition,
} from '@suzubase/shared-types';

export interface PermissionDecision {
  allowed: boolean;
  matched: string[];
}

@Injectable()
export class AuthorizationService {
  private membership(context: TenantContext) {
    return and(eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      isNull(tenantMembers.disabledAt));
  }

  private appRuleMatches(context: TenantContext, action: AppAction) {
    return sql`EXISTS (
      SELECT 1 FROM ${appVersions}
      CROSS JOIN LATERAL jsonb_array_elements(${appVersions.aclConfiguration}->'app') AS grant_rule(rule)
      WHERE ${appVersions.tenantId} = ${apps.tenantId}
        AND ${appVersions.appId} = ${apps.id}
        AND ${appVersions.version} = ${apps.publishedSchemaVersion}
        AND grant_rule.rule->>'action' = ${action}
        AND (
          (grant_rule.rule->'subject'->>'kind' = 'user' AND grant_rule.rule->'subject'->>'id' = ${context.userId})
          OR (grant_rule.rule->'subject'->>'kind' = 'group' AND EXISTS (
            SELECT 1 FROM ${groupMembers}
            WHERE ${groupMembers.tenantId} = ${apps.tenantId} AND ${groupMembers.userId} = ${context.userId}
              AND ${groupMembers.groupId}::text = grant_rule.rule->'subject'->>'id'
          ))
          OR (grant_rule.rule->'subject'->>'kind' = 'organization' AND EXISTS (
            SELECT 1 FROM ${tenantMembers} WHERE ${this.membership(context)}
              AND ${tenantMembers.organizationId}::text = grant_rule.rule->'subject'->>'id'
          ))
          OR (grant_rule.rule->'subject'->>'kind' = 'everyone' AND EXISTS (
            SELECT 1 FROM ${tenantMembers} WHERE ${this.membership(context)}
              AND ${tenantMembers.memberKind} = 'member'
          ))
        )
    )`;
  }

  /**
   * Contract II space boundary, evaluated against the apps row in scope:
   * no space -> open; deleted space -> closed for everyone; public space ->
   * open (AppACL still decides); members-only space -> the caller must match
   * a space_members subject (user / group / organization, with optional
   * descendant expansion for organizations). Tenant admins do NOT bypass
   * this: data access requires the controlled elevation (joining the space).
   */
  /** R7 sub-gate B: the caller is a guest iff the DB membership row says so. */
  private isGuestCaller(context: TenantContext) {
    return sql`EXISTS (
      SELECT 1 FROM ${tenantMembers}
      WHERE ${and(this.membership(context), eq(tenantMembers.memberKind, 'guest'))}
    )`;
  }

  /**
   * Guest branch of Contract II: a guest sees an app only inside a space
   * that has guest access enabled AND where the guest holds an active
   * guest_memberships row. Visibility, space_members and tenant admin
   * status are all irrelevant for guests; spaceless apps are invisible.
   */
  private guestBoundary(context: TenantContext) {
    return sql`(
      ${apps.spaceId} IS NOT NULL AND EXISTS (
        SELECT 1 FROM ${spaces}
        WHERE ${spaces.tenantId} = ${apps.tenantId} AND ${spaces.id} = ${apps.spaceId}
          AND ${spaces.status} = 'active' AND ${spaces.guestAccess}
          AND EXISTS (
            SELECT 1 FROM ${guestMemberships}
            WHERE ${guestMemberships.tenantId} = ${spaces.tenantId}
              AND ${guestMemberships.spaceId} = ${spaces.id}
              AND ${guestMemberships.userId} = ${context.userId}
              AND ${guestMemberships.status} = 'active'
          )
      )
    )`;
  }

  private spaceBoundary(context: TenantContext) {
    return sql`(
      CASE WHEN ${this.isGuestCaller(context)} THEN ${this.guestBoundary(context)} ELSE (
      ${apps.spaceId} IS NULL OR EXISTS (
        SELECT 1 FROM ${spaces}
        WHERE ${spaces.tenantId} = ${apps.tenantId} AND ${spaces.id} = ${apps.spaceId}
          AND ${spaces.status} = 'active'
          AND (
            ${spaces.visibility} = 'public'
            OR EXISTS (
              SELECT 1 FROM ${spaceMembers}
              WHERE ${spaceMembers.tenantId} = ${spaces.tenantId} AND ${spaceMembers.spaceId} = ${spaces.id}
              AND (NOT ${spaceMembers.viaElevation} OR ${spaceMembers.elevationExpiresAt} > clock_timestamp())
              AND (
                (${spaceMembers.subjectKind} = 'user' AND ${spaceMembers.subjectId} = ${context.userId})
                OR (${spaceMembers.subjectKind} = 'group' AND EXISTS (
                  SELECT 1 FROM ${groupMembers}
                  WHERE ${groupMembers.tenantId} = ${apps.tenantId} AND ${groupMembers.userId} = ${context.userId}
                    AND ${groupMembers.groupId} = ${spaceMembers.subjectId}
                ))
                OR (${spaceMembers.subjectKind} = 'organization' AND EXISTS (
                  SELECT 1 FROM ${tenantMembers} WHERE ${this.membership(context)}
                    AND ${tenantMembers.organizationId} IS NOT NULL
                    AND EXISTS (
                      WITH RECURSIVE org_chain AS (
                        SELECT o.id AS oid, o.parent_id AS parent, 0 AS depth FROM organizations o
                        WHERE o.tenant_id = ${apps.tenantId} AND o.id = ${tenantMembers.organizationId}
                        UNION ALL
                        SELECT o.id, o.parent_id, c.depth + 1 FROM organizations o
                        JOIN org_chain c ON o.tenant_id = ${apps.tenantId} AND o.id = c.parent
                        WHERE c.depth < 32
                      )
                      SELECT 1 FROM org_chain WHERE oid = ${spaceMembers.subjectId}
                        AND (${spaceMembers.includeDescendants} OR depth = 0)
                    )
                ))
              )
            )
          )
      )
      ) END
    )`;
  }

  appScope(context: TenantContext, appId: string | undefined, action: AppAction = 'view') {
    return and(eq(apps.tenantId, context.tenantId), appId ? eq(apps.id, appId) : undefined, isNull(apps.deletedAt),
      eq(apps.activationState, 'active'),
      this.spaceBoundary(context),
      this.appAction(context, action));
  }

  private appAction(context: TenantContext, action: AppAction) {
    return and(
      sql`EXISTS (SELECT 1 FROM ${tenantMembers} WHERE ${this.membership(context)})`,
      action === 'workflow-repair' ? this.appRuleMatches(context, action) : or(
        eq(apps.createdBy, context.userId),
        sql`EXISTS (SELECT 1 FROM ${tenantMembers} WHERE ${this.membership(context)} AND ${tenantMembers.isAdmin})`,
        this.appRuleMatches(context, action),
      ),
    );
  }

  appManagementScope(context: TenantContext) {
    return and(eq(apps.tenantId, context.tenantId), eq(apps.activationState, 'active'),
      this.spaceBoundary(context), this.appAction(context, 'manage'));
  }

  // B2-D X-W8: applications the caller manages, for the statistics
  // surface. Unlike appManagementScope this deliberately does NOT
  // filter on activationState -- statistics must report NOT_ACTIVATED
  // applications too (the U-12 status triple) -- and it excludes
  // soft-deleted applications. Space boundary and the manage action
  // keep the official "management authority" semantics.
  appStatisticsScope(context: TenantContext) {
    return and(eq(apps.tenantId, context.tenantId), isNull(apps.deletedAt),
      this.spaceBoundary(context), this.appAction(context, 'manage'));
  }

  async requireRecycleAccess(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select({ allowed: tenantMembers.canManageRecycleBin }).from(tenantMembers)
      .where(this.membership(context));
    return member?.allowed ?? false;
  }

  async canCreateApp(tx: TenantTransaction, context: TenantContext) {
    // Perfection A6 (N-12 reverify, confirmed): guests are bound to
    // individual spaces by guest_memberships and must never create
    // apps -- the tenant-wide allowAppCreation switch previously let a
    // guest principal through this gate, so the UI offered creation
    // and the refusal only arrived after the form was filled in.
    if (context.principalKind === 'guest' || context.principalKind === 'sample-guest') return false;
    const [member] = await tx.select({ allowed: tenantMembers.canCreateApps, admin: tenantMembers.isAdmin, tenantAllows: tenants.allowAppCreation })
      .from(tenantMembers).innerJoin(tenants, eq(tenants.id, tenantMembers.tenantId)).where(this.membership(context));
    return Boolean(member && (member.admin || member.allowed || member.tenantAllows));
  }

  async configuration(tx: TenantTransaction, context: TenantContext, appId: string, version: number) {
    const [snapshot] = await tx.select({ acl: appVersions.aclConfiguration }).from(appVersions).where(and(
      eq(appVersions.tenantId, context.tenantId), eq(appVersions.appId, appId), eq(appVersions.version, version),
    ));
    if (!snapshot) throw new NotFoundException('无权限');
    return snapshot.acl;
  }

  async principal(tx: TenantTransaction, context: TenantContext) {
    const [member] = await tx.select().from(tenantMembers).where(this.membership(context));
    if (!member) throw new NotFoundException('无权限');
    const identity = { ...context, principalKind: member.memberKind };
    if (member.memberKind === 'guest') {
      // R7 sub-gate B: forced regardless of stored columns (the row CHECK
      // already forbids them; this is the evaluation-time guarantee).
      return { ...identity, organizationId: null, groups: [] as string[] };
    }
    const groups = await tx.select({ id: groupMembers.groupId }).from(groupMembers).where(and(
      eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, context.userId),
    ));
    return { ...identity, organizationId: member.organizationId, groups: groups.map(({ id }) => id) };
  }

  /** Organization ids on the path from `organizationId` up to the root (inclusive). */
  async organizationAncestors(tx: TenantTransaction, tenantId: string, organizationId: string | null) {
    if (!organizationId) return new Set<string>();
    const rows = await tx.select({ id: organizations.id, parentId: organizations.parentId })
      .from(organizations).where(eq(organizations.tenantId, tenantId));
    const parent = new Map(rows.map(({ id, parentId }) => [id, parentId]));
    const chain = new Set<string>();
    let current: string | null = organizationId;
    while (current && !chain.has(current) && chain.size <= 32) {
      chain.add(current);
      current = parent.get(current) ?? null;
    }
    return chain;
  }

  /** space_members rows a principal matches (same semantics as spaceBoundary). */
  matchedSpaceSubjects(
    principal: { userId: string; organizationId: string | null; groups: string[] },
    members: (typeof spaceMembers.$inferSelect)[],
    ancestors: Set<string>,
  ) {
    return members.filter((member) => {
      // R6-6A: an elevation membership at or past its expiry never matches.
      if (member.viaElevation && (!member.elevationExpiresAt
        || new Date(member.elevationExpiresAt).getTime() <= Date.now())) return false;
      if (member.subjectKind === 'user') return member.subjectId === principal.userId;
      if (member.subjectKind === 'group') return principal.groups.includes(member.subjectId);
      if (!principal.organizationId) return false;
      return member.includeDescendants ? ancestors.has(member.subjectId)
        : member.subjectId === principal.organizationId;
    });
  }

  /**
   * Point-in-time space access for one caller, mirroring spaceBoundary plus
   * the metadata-management side of the contract II matrix: tenant admins
   * may manage space metadata without entering, but data access always
   * requires canEnter (elevation = joining as a member first).
   */
  async spaceAccess(tx: TenantTransaction, context: TenantContext, spaceId: string) {
    const [space] = await tx.select().from(spaces).where(and(
      eq(spaces.tenantId, context.tenantId), eq(spaces.id, spaceId),
    ));
    if (!space) throw new NotFoundException('无权限');
    const principal = await this.principal(tx, context);
    const [memberRow] = await tx.select({ isAdmin: tenantMembers.isAdmin, memberKind: tenantMembers.memberKind }).from(tenantMembers)
      .where(this.membership(context));
    const members = await tx.select().from(spaceMembers).where(and(
      eq(spaceMembers.tenantId, context.tenantId), eq(spaceMembers.spaceId, spaceId),
    ));
    if (memberRow?.memberKind === 'guest') {
      // R7 sub-gate B: guests enter only via an active guest membership in
      // a guest-enabled space; they never manage metadata or administer.
      const [guestMembership] = await tx.select({ status: guestMemberships.status }).from(guestMemberships)
        .where(and(eq(guestMemberships.tenantId, context.tenantId),
          eq(guestMemberships.spaceId, spaceId), eq(guestMemberships.userId, context.userId)));
      return {
        space, members, matched: [] as typeof members,
        isSpaceAdmin: false, isTenantAdmin: false,
        canEnter: space.status === 'active' && space.guestAccess && guestMembership?.status === 'active',
        canManageMetadata: false,
      };
    }
    const ancestors = await this.organizationAncestors(tx, context.tenantId, principal.organizationId);
    const matched = this.matchedSpaceSubjects(principal, members, ancestors);
    const isTenantAdmin = Boolean(memberRow?.isAdmin);
    const canEnter = space.status === 'active' && (space.visibility === 'public' || matched.length > 0);
    return {
      space, members, matched,
      isSpaceAdmin: matched.some(({ role }) => role === 'admin'),
      isTenantAdmin,
      canEnter,
      canManageMetadata: matched.some(({ role }) => role === 'admin') || isTenantAdmin,
    };
  }

  private matches(principal: Principal, subject: AclSubject | RecordSubject) {
    switch (subject.kind) {
      case 'everyone': return principal.principalKind === 'member';
      case 'creator': return eq(records.createdBy, principal.userId);
      case 'user': return subject.id === principal.userId;
      case 'organization': return subject.id === principal.organizationId;
      case 'group': return principal.groups.includes(subject.id);
      case 'user-field': return sql`${records.data}->>${subject.id}::text = ${principal.userId}`;
      case 'organization-field': return principal.organizationId === null ? false :
        sql`${records.data}->>${subject.id}::text = ${principal.organizationId}`;
      case 'group-field': return principal.groups.length === 0 ? false :
        sql`(${records.data}->>${subject.id}::text) IN (${sql.join(principal.groups.map((id) => sql`${id}`), sql`,`)})`;
    }
  }

  condition(context: TenantContext, condition: ViewCondition, type?: FieldType) {
    const value = sql`(${records.data} ->> ${condition.fieldId}::text)`;
    const empty = type && (multiOptionFieldTypes.has(type) || type === 'attachment')
      ? sql`COALESCE(${value}, '') IN ('', '[]')` : sql`COALESCE(${value}, '') = ''`;
    switch (condition.operator) {
      case 'eq': {
        const exact = sql`${value} = ${condition.value}`;
        if (type === 'number') return and(exact,
          sql`(CASE WHEN ${value} ~ ${indexNumericPattern} THEN ${value}::numeric END) = ${condition.value}::numeric`);
        return type && fieldContract[type].index ? and(exact, sql`md5(${value}) = md5(${condition.value})`) : exact;
      }
      case 'ne': return sql`${value} <> ${condition.value}`;
      case 'empty': return empty;
      case 'nonempty': return sql`NOT (${empty})`;
      case 'current-user': return sql`${value} = ${context.userId}`;
      case 'current-user-group': return sql`EXISTS (
        SELECT 1 FROM ${groupMembers}
        WHERE ${groupMembers.tenantId} = ${records.tenantId}
          AND ${groupMembers.userId} = ${context.userId}
          AND ${groupMembers.groupId}::text = ${value}
      )`;
    }
  }

  recordRules(principal: Principal, acl: AclConfiguration, action: RecordAction, types: ReadonlyMap<string, FieldType>) {
    return acl.record.filter((rule) => rule.action === action).map((rule) => {
      const subject = this.matches(principal, rule.subject);
      const predicate = subject === false ? sql`false` : and(
        subject === true ? undefined : subject,
        ...rule.conditions.map((condition) => this.condition(principal, condition, types.get(condition.fieldId))),
      ) ?? sql`true`;
      return { id: rule.id, predicate };
    });
  }

  recordScope(access: RecordAccess, action: RecordAction) {
    const rules = this.recordRules(access.principal, access.acl, action, access.types);
    return rules.length ? or(...rules.map(({ predicate }) => predicate)) : undefined;
  }

  fieldDecision(access: RecordAccess, fieldId: string, action: FieldAction): PermissionDecision {
    if (action === 'view' && access.formulaRefs?.get(fieldId)?.some((id) => !access.types.has(id) || !this.fieldDecision(access, id, 'view').allowed)) {
      return { allowed: false, matched: [] };
    }
    const rules = access.acl.field.filter((rule) => rule.fieldId === fieldId && rule.action === action);
    const matched = rules.filter((rule) => this.matches(access.principal, rule.subject) === true).map(({ id }) => id);
    return rules.length ? { allowed: matched.length > 0, matched } : { allowed: true, matched: ['default-field-access'] };
  }

  editable(access: RecordAccess, fieldId: string) {
    return this.fieldDecision(access, fieldId, 'view').allowed && this.fieldDecision(access, fieldId, 'edit').allowed;
  }

  projection(access: RecordAccess) {
    const hidden = [...access.types.keys()].filter((id) => !this.fieldDecision(access, id, 'view').allowed);
    return hidden.length ? sql<(typeof records.$inferSelect)['data']>`
      ${records.data} - ARRAY[${sql.join(hidden.map((id) => sql`${id}::text`), sql`,`)}]::text[]
    ` : records.data;
  }

  async validateDirectorySubject(tx: TenantTransaction, context: TenantContext, subject: DirectorySubject) {
    const identity = {
      user: [tenantMembers, tenantMembers.tenantId, tenantMembers.userId],
      organization: [organizations, organizations.tenantId, organizations.id],
      group: [memberGroups, memberGroups.tenantId, memberGroups.id],
    } as const;
    const [table, tenantColumn, idColumn] = identity[subject.kind];
    const [target] = await tx.select({ id: idColumn }).from(table)
      .where(and(eq(tenantColumn, context.tenantId), eq(idColumn, subject.id))).for('key share');
    if (!target) throw new BadRequestException('Unknown permission subject');
  }

  /**
   * Track C: evaluate one identity x record against an arbitrary schema
   * version's ACL (used for the draft side of the permission comparison).
   * App decisions are computed from the version's rules in memory (the SQL
   * appScope path is bound to the published version); record and field
   * decisions reuse the same recordScope/fieldDecision machinery as the
   * published preview, so both sides share one evaluation engine.
   * Field-based subjects whose value is empty/missing on the sample record
   * are reported as indeterminate instead of a definite answer.
   */
  async previewVersion(tx: TenantTransaction, actor: TenantContext, appId: string, targetId: string,
    selection: { recordId?: string; conditions?: ViewCondition[] }, fields: FieldDefinition[], version: number) {
    const { recordId, conditions } = selection;
    const types = new Map(fields.map(({ fieldId, type }) => [fieldId, type]));
    const formulaRefs = formulaReferences(fields);
    const [app] = await tx.select().from(apps).where(and(
      eq(apps.tenantId, actor.tenantId), eq(apps.id, appId)));
    if (!app) throw new NotFoundException('無権限');
    const target = { tenantId: actor.tenantId, userId: targetId };
    const principal = await this.principal(tx, target);
    const acl = await this.configuration(tx, target, appId, version);
    const access = { principal, acl, types, formulaRefs };
    const [member] = await tx.select({ isAdmin: tenantMembers.isAdmin }).from(tenantMembers)
      .where(this.membership(target));
    const privileged = Boolean(member?.isAdmin) || (app as { createdBy?: string }).createdBy === targetId;
    // R2 TRACK-B (B-M03): the draft side must honour the same space boundary
    // as the published appScope path (Contract II): a members-only space the
    // target cannot enter closes every app action, for admins and the app
    // creator too; guests enter only through an active guest membership.
    let spaceClosed = false;
    if (app.spaceId) {
      try {
        const entry = await this.spaceAccess(tx, target, app.spaceId);
        spaceClosed = !entry.canEnter;
      } catch { spaceClosed = true; }
    }
    const appDecisions = {} as Record<AppAction, PermissionDecision>;
    for (const action of appActions) {
      const matched = acl.app.filter((rule) => rule.action === action && this.matches(principal, rule.subject) === true).map(({ id }) => id);
      // The published appScope path grants workflow-repair only through an
      // explicit rule (no creator/admin bypass); mirror that here.
      const bypass = action === 'workflow-repair' ? false : privileged;
      appDecisions[action] = { allowed: !spaceClosed && (bypass || matched.length > 0),
        matched: spaceClosed ? [] : bypass && !matched.length ? ['app-owner-or-tenant-admin'] : matched };
    }
    let candidates = and(eq(records.tenantId, target.tenantId), eq(records.appId, appId), isNull(records.deletedAt));
    if (recordId) candidates = and(candidates, eq(records.id, recordId));
    let matchedRecords: string | undefined;
    if (conditions) {
      candidates = and(candidates, this.recordScope(access, 'view'),
        ...conditions.map((condition) => this.condition(target, condition, types.get(condition.fieldId))));
      const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(candidates);
      matchedRecords = count;
    }
    const recordDecisions = {} as Record<RecordAction, PermissionDecision & { allowedRecords?: string }>;
    for (const action of recordActions) {
      const gates = action === 'view' ? ['view'] as const : ['view', action] as const;
      const decision: PermissionDecision & { allowedRecords?: string } = {
        allowed: false, matched: [], ...(conditions && { allowedRecords: '0' }),
      };
      recordDecisions[action] = decision;
      if (!gates.every((gate) => appDecisions[gate].allowed) || (!recordId && !conditions)) continue;
      const where = and(candidates, ...gates.map((gate) => this.recordScope(access, gate)));
      if (conditions) {
        const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(where);
        decision.allowedRecords = count;
        decision.allowed = count !== '0';
      } else {
        const [record] = await tx.select({ id: records.id }).from(records).where(where).limit(1);
        decision.allowed = Boolean(record);
      }
      if (!decision.allowed) continue;
      const rules = this.recordRules(principal, acl, action, types);
      if (!rules.length) decision.matched.push('default-record-access');
      for (const rule of rules) {
        const [matched] = await tx.select({ id: records.id }).from(records).where(and(where, rule.predicate)).limit(1);
        if (matched) decision.matched.push(rule.id);
      }
    }
    const fieldDecisions = Object.fromEntries([...types.keys()].map((id) => [id, Object.fromEntries(
      fieldActions.map((action) => {
        const decision = this.fieldDecision(access, id, action);
        const recordGate = (!recordId && !conditions) || recordDecisions[action === 'view' ? 'view' : 'edit'].allowed;
        const enabled = recordGate && (action === 'view' ? appDecisions.view.allowed :
          appDecisions.edit.allowed && this.editable(access, id));
        return [action, enabled ? decision : { allowed: false, matched: [] }];
      }),
    )]));
    const indeterminate: { scope: string; action?: string; object: string; reason: string; nextStep: string }[] = [];
    if (recordId) {
      const [record] = await tx.select({ data: records.data }).from(records).where(and(
        eq(records.tenantId, target.tenantId), eq(records.appId, appId), eq(records.id, recordId)));
      const data = (record?.data ?? {}) as Record<string, unknown>;
      for (const rule of acl.record) {
        const subject = rule.subject as { kind: string; id?: string };
        if (['user-field', 'organization-field', 'group-field'].includes(subject.kind) && subject.id) {
          if (!types.has(subject.id)) {
            indeterminate.push({ scope: 'record', action: rule.action, object: subject.id,
              reason: 'subject-field-missing', nextStep: 'recalculate-or-verify-with-test-identity' });
          } else {
            const value = data[subject.id];
            if (value === undefined || value === null || value === '') {
              indeterminate.push({ scope: 'record', action: rule.action, object: subject.id,
                reason: 'subject-field-value-empty', nextStep: 'recalculate-or-verify-with-test-identity' });
            }
          }
        }
        for (const condition of rule.conditions) {
          if (!types.has(condition.fieldId)) {
            indeterminate.push({ scope: 'record', action: rule.action, object: condition.fieldId,
              reason: 'condition-field-missing', nextStep: 'recalculate-or-verify-with-test-identity' });
          }
        }
      }
    }
    return { app: appDecisions, record: recordDecisions, fields: fieldDecisions,
      indeterminate, ...(conditions && { matchedRecords }) };
  }

  async preview(tx: TenantTransaction, actor: TenantContext, appId: string, targetId: string,
    selection: { recordId?: string; conditions?: ViewCondition[] }, fields: FieldDefinition[]) {
    const { recordId, conditions } = selection;
    const types = new Map(fields.map(({ fieldId, type }) => [fieldId, type]));
    const formulaRefs = formulaReferences(fields);
    const [app] = await tx.select().from(apps).where(this.appScope(actor, appId, 'manage'));
    if (!app) throw new NotFoundException('无权限');
    const target = { tenantId: actor.tenantId, userId: targetId };
    const principal = await this.principal(tx, target);
    const acl = await this.configuration(tx, target, appId, app.publishedSchemaVersion);
    const access = { principal, acl, types, formulaRefs };
    const appDecisions = {} as Record<AppAction, PermissionDecision>;
    for (const action of appActions) {
      const [row] = await tx.select({ id: apps.id }).from(apps).where(this.appScope(target, appId, action));
      const matched = acl.app.filter((rule) => rule.action === action && this.matches(principal, rule.subject) === true).map(({ id }) => id);
      const allowed = Boolean(row);
      appDecisions[action] = { allowed, matched: allowed && !matched.length ? ['app-owner-or-tenant-admin'] : matched };
    }
    let candidates = and(eq(records.tenantId, target.tenantId), eq(records.appId, appId), isNull(records.deletedAt));
    let matchedRecords: string | undefined;
    if (recordId) candidates = and(candidates, eq(records.id, recordId));
    if (conditions) {
      const [actorCanView] = await tx.select({ id: apps.id }).from(apps).where(this.appScope(actor, appId, 'view'));
      const acting = { principal: await this.principal(tx, actor), acl, types, formulaRefs };
      if (!actorCanView || conditions.some(({ fieldId }) => !this.fieldDecision(acting, fieldId, 'view').allowed)) {
        throw new NotFoundException('无权限');
      }
      candidates = and(candidates, this.recordScope(acting, 'view'),
        ...conditions.map((condition) => this.condition(target, condition, types.get(condition.fieldId))));
      const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(candidates);
      matchedRecords = count;
    }
    const recordDecisions = {} as Record<RecordAction, PermissionDecision & { allowedRecords?: string }>;
    for (const action of recordActions) {
      const gates = action === 'view' ? ['view'] as const : ['view', action] as const;
      const decision: PermissionDecision & { allowedRecords?: string } = {
        allowed: false, matched: [], ...(conditions && { allowedRecords: '0' }),
      };
      recordDecisions[action] = decision;
      if (!gates.every((gate) => appDecisions[gate].allowed) || (!recordId && !conditions)) continue;
      const where = and(candidates, ...gates.map((gate) => this.recordScope(access, gate)));
      if (conditions) {
        const [{ count }] = await tx.select({ count: sql<string>`count(*)::text` }).from(records).where(where);
        decision.allowedRecords = count;
        decision.allowed = count !== '0';
      } else {
        const [record] = await tx.select({ id: records.id }).from(records).where(where).limit(1);
        decision.allowed = Boolean(record);
      }
      if (!decision.allowed) continue;
      const rules = this.recordRules(principal, acl, action, types);
      if (!rules.length) decision.matched.push('default-record-access');
      for (const rule of rules) {
        const [matched] = await tx.select({ id: records.id }).from(records).where(and(where, rule.predicate)).limit(1);
        if (matched) decision.matched.push(rule.id);
      }
    }
    const fieldDecisions = Object.fromEntries([...types.keys()].map((id) => [id, Object.fromEntries(
      fieldActions.map((action) => {
        const decision = this.fieldDecision(access, id, action);
        const recordGate = (!recordId && !conditions) || recordDecisions[action === 'view' ? 'view' : 'edit'].allowed;
        const enabled = recordGate && (action === 'view' ? appDecisions.view.allowed :
          appDecisions.edit.allowed && this.editable(access, id));
        return [action, enabled ? decision : { allowed: false, matched: [] }];
      }),
    )]));
    let spaceSection: Record<string, unknown> | null = null;
    if (app.spaceId) {
      const [space] = await tx.select().from(spaces).where(and(
        eq(spaces.tenantId, actor.tenantId), eq(spaces.id, app.spaceId),
      ));
      if (space) {
        const members = await tx.select().from(spaceMembers).where(and(
          eq(spaceMembers.tenantId, actor.tenantId), eq(spaceMembers.spaceId, space.id),
        ));
        const ancestors = await this.organizationAncestors(tx, actor.tenantId, principal.organizationId);
        const matched = this.matchedSpaceSubjects(principal, members, ancestors);
        const boundaryAllowed = space.status === 'active'
          && (space.visibility === 'public' || matched.length > 0);
        spaceSection = {
          spaceId: space.id, name: space.name, visibility: space.visibility, status: space.status,
          boundaryAllowed,
          matchedSubjects: matched.map(({ subjectKind, subjectId, role }) => ({ subjectKind, subjectId, role })),
          note: space.status !== 'active' ? 'space-deleted'
            : space.visibility === 'public' ? 'public-space-boundary-open'
              : matched.length ? 'space-member' : 'not-a-space-member',
        };
      }
    }
    // R2 TRACK-B (B-M03): the published side reports indeterminate items with
    // the same semantics as previewVersion, so the permission comparison is
    // symmetric: a field-based subject whose deciding value is empty/missing
    // on the sample record is never a definite allowed/denied on either side.
    const indeterminate: { scope: string; action?: string; object: string; reason: string; nextStep: string }[] = [];
    if (recordId) {
      const [record] = await tx.select({ data: records.data }).from(records).where(and(
        eq(records.tenantId, target.tenantId), eq(records.appId, appId), eq(records.id, recordId)));
      const data = (record?.data ?? {}) as Record<string, unknown>;
      for (const rule of acl.record) {
        const subject = rule.subject as { kind: string; id?: string };
        if (['user-field', 'organization-field', 'group-field'].includes(subject.kind) && subject.id) {
          if (!types.has(subject.id)) {
            indeterminate.push({ scope: 'record', action: rule.action, object: subject.id,
              reason: 'subject-field-missing', nextStep: 'recalculate-or-verify-with-test-identity' });
          } else {
            const value = data[subject.id];
            if (value === undefined || value === null || value === '') {
              indeterminate.push({ scope: 'record', action: rule.action, object: subject.id,
                reason: 'subject-field-value-empty', nextStep: 'recalculate-or-verify-with-test-identity' });
            }
          }
        }
        for (const condition of rule.conditions) {
          if (!types.has(condition.fieldId)) {
            indeterminate.push({ scope: 'record', action: rule.action, object: condition.fieldId,
              reason: 'condition-field-missing', nextStep: 'recalculate-or-verify-with-test-identity' });
          }
        }
      }
    }
    await tx.insert(permissionAudit).values({
      tenantId: actor.tenantId, appId, actorId: actor.userId, targetUserId: targetId, recordId, recordConditions: conditions,
    });
    return {
      app: appDecisions, record: recordDecisions, fields: fieldDecisions,
      space: spaceSection, indeterminate, ...(conditions && { matchedRecords }),
    };
  }
}

type Principal = Awaited<ReturnType<AuthorizationService['principal']>>;
export interface RecordAccess {
  principal: Principal;
  acl: AclConfiguration;
  types: ReadonlyMap<string, FieldType>;
  formulaRefs?: ReadonlyMap<string, string[]>;
}

export function formulaReferences(fields: FieldDefinition[]) {
  const references = new Map<string, string[]>();
  const topLevel = new Set(fields.map(({ fieldId }) => fieldId));
  const parents = new Map(fields.flatMap((field) => (field.table?.fields ?? []).map((child) => [child.fieldId, field.fieldId])));
  for (const { fieldId, formula } of fields) {
    if (!formula) continue;
    const ids: string[] = [];
    mapFormulaReferences(formula, (id) => {
      ids.push(topLevel.has(id) ? id : parents.get(id) ?? id);
      return id;
    });
    references.set(fieldId, ids);
  }
  return references;
}
