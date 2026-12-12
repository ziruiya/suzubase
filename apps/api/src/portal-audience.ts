// BATCH3-C X-W1: portal display targets (per-item audience).
//
// The official Wide-course portal extension controls, per portal
// item, which users / groups / organizations may see it. Native form
// here (BATCH3-DECISIONS §8.2): items are applications, spaces and
// announcements (the Todo class is a type under announcements), the
// audience is view-only, and an item with no target rows is visible
// to everyone. Items outside the caller's audience are omitted
// entirely from portal reads -- never rendered, never counted -- so
// their existence does not leak. Tenant administrators manage the
// targets and always see every item on portal read paths (the
// management privilege, same posture as the announcement admin
// surface); guests have an empty principal set and only ever see
// untargeted items.
import { Injectable } from '@nestjs/common';
import {
  and, eq, groupMembers, inArray, portalDisplayTargets, tenantMembers,
  type PortalDisplayItemKind, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { AuthorizationService } from './authorization';

export interface DisplayTarget {
  principalKind: 'user' | 'group' | 'organization';
  principalId: string;
  includeDescendants: boolean;
}

export interface CallerPrincipals {
  userId: string;
  groupIds: string[];
  organizationId: string | null;
  organizationAncestors: Set<string>;
  isAdmin: boolean;
  guest: boolean;
}

@Injectable()
export class PortalAudienceService {
  constructor(private readonly authorization: AuthorizationService) {}

  /** The caller's principal set for audience matching. */
  async principals(tx: TenantTransaction, context: TenantContext): Promise<CallerPrincipals> {
    const [member] = await tx.select({
      isAdmin: tenantMembers.isAdmin, disabledAt: tenantMembers.disabledAt,
      organizationId: tenantMembers.organizationId, memberKind: tenantMembers.memberKind,
    }).from(tenantMembers).where(and(
      eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
    ));
    const guest = context.principalKind === 'guest' || context.principalKind === 'sample-guest'
      || member?.memberKind === 'guest' || !member;
    if (guest) {
      return {
        userId: context.userId, groupIds: [], organizationId: null,
        organizationAncestors: new Set(), isAdmin: false, guest: true,
      };
    }
    const groups = await tx.select({ groupId: groupMembers.groupId }).from(groupMembers).where(and(
      eq(groupMembers.tenantId, context.tenantId), eq(groupMembers.userId, context.userId),
    ));
    const organizationId = member.organizationId ?? null;
    return {
      userId: context.userId,
      groupIds: groups.map((row) => row.groupId),
      organizationId,
      organizationAncestors: await this.authorization.organizationAncestors(tx, context.tenantId, organizationId),
      isAdmin: Boolean(member.isAdmin && !member.disabledAt),
      guest: false,
    };
  }

  /** Target rows for a set of items, keyed by item id. */
  async targetsFor(tx: TenantTransaction, context: TenantContext,
    itemKind: PortalDisplayItemKind, itemIds: string[]): Promise<Map<string, DisplayTarget[]>> {
    const map = new Map<string, DisplayTarget[]>();
    if (!itemIds.length) return map;
    const rows = await tx.select({
      itemId: portalDisplayTargets.itemId, principalKind: portalDisplayTargets.principalKind,
      principalId: portalDisplayTargets.principalId,
      includeDescendants: portalDisplayTargets.includeDescendants,
    }).from(portalDisplayTargets).where(and(
      eq(portalDisplayTargets.tenantId, context.tenantId),
      eq(portalDisplayTargets.itemKind, itemKind),
      inArray(portalDisplayTargets.itemId, itemIds),
    ));
    for (const row of rows) {
      const list = map.get(row.itemId) ?? [];
      list.push({
        principalKind: row.principalKind, principalId: row.principalId,
        includeDescendants: row.includeDescendants,
      });
      map.set(row.itemId, list);
    }
    return map;
  }

  /** One item against one caller: no rows = everyone; else any match. */
  matches(targets: DisplayTarget[] | undefined, caller: CallerPrincipals): boolean {
    if (!targets || !targets.length) return true;
    if (caller.guest) return false;
    return targets.some((target) => {
      if (target.principalKind === 'user') return target.principalId === caller.userId;
      if (target.principalKind === 'group') return caller.groupIds.includes(target.principalId);
      if (!caller.organizationId) return false;
      return target.includeDescendants
        ? caller.organizationAncestors.has(target.principalId)
        : target.principalId === caller.organizationId;
    });
  }

  /**
   * Filter a portal item list down to what the caller may see.
   * Tenant administrators bypass targeting (management privilege).
   */
  async filterVisible<T>(tx: TenantTransaction, context: TenantContext,
    itemKind: PortalDisplayItemKind, items: T[], idOf: (item: T) => string): Promise<T[]> {
    if (!items.length) return items;
    const caller = await this.principals(tx, context);
    if (caller.isAdmin) return items;
    const targets = await this.targetsFor(tx, context, itemKind, items.map(idOf));
    return items.filter((item) => this.matches(targets.get(idOf(item)), caller));
  }
}
