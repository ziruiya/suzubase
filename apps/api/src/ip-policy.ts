import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  eq, tenantIpPolicies, tenantIpRules, withTenantTransaction,
} from '@suzubase/db';

// R7 security sub-gate A (T4 IP restriction), frozen spec
// suzubase-sga-spec-final-freeze-20261201.
//
// Decision model (spec R1, strict fail-closed):
//   * Every decide() first probes the policy row by primary key
//     (version + enabled). If the probe fails (DB down / timeout) the
//     request is DENIED no matter what the in-process cache holds.
//   * If the probe matches the cached snapshot (same version + enabled),
//     the cached rule set decides. Otherwise the full snapshot
//     (policy + rules in one tenant transaction) is reloaded; a failed
//     reload also DENIES.
//   * No policy row / enabled=false (confirmed by a successful probe)
//     means ALLOW. A policy change is visible to every request whose
//     probe starts after the commit; in-flight requests are not aborted.
//   * An unparseable client IP is DENIED while a policy is enabled.
//
// The client IP itself comes only from clientIp() (client-ip.ts), which
// honors forwarded headers solely for trusted proxy peers.

export const SYSTEM_PRINCIPAL_ID = '00000000-0000-0000-0000-0000000000a1';

export interface ParsedIp {
  version: 4 | 6;
  value: bigint;
  normalized: string;
}

const V4_MAPPED_HIGH = 0xffffn; // ::ffff:0:0/96 high 48 bits after the zero run

function parseIpv4(text: string): ParsedIp | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return { version: 4, value, normalized: parts.map((part) => String(Number(part))).join('.') };
}

function formatIpv6(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  // Longest run of zero groups (length >= 2) becomes "::".
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength) { bestLength = j - i; bestStart = i; }
    i = j;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLength).join(':');
  return `${left}::${right}`;
}

function parseIpv6Raw(text: string): { value: bigint } | null {
  if (text.length === 0 || text.includes('%')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string, allowV4: boolean): number[] | null => {
    if (side === '') return [];
    const parts = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part.includes('.')) {
        if (!allowV4 || i !== parts.length - 1) return null;
        const v4 = parseIpv4(part);
        if (!v4) return null;
        groups.push(Number(v4.value >> 16n), Number(v4.value & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  };
  let groups: number[];
  if (halves.length === 2) {
    const left = parseSide(halves[0]!, false);
    const right = parseSide(halves[1]!, true);
    if (!left || !right || left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    const all = parseSide(text, true);
    if (!all || all.length !== 8) return null;
    groups = all;
  }
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return { value };
}

/**
 * Strict IP literal parsing: no ports, no lists, no DNS names, no
 * surrounding whitespace. IPv4-mapped IPv6 (::ffff:a.b.c.d) is stripped
 * to the IPv4 form so a mapped peer matches IPv4 rules.
 */
export function parseIpLiteral(input: unknown): ParsedIp | null {
  if (typeof input !== 'string' || input.length === 0 || input.trim() !== input) return null;
  if (input.includes(',') || input.includes('/') || input.includes(' ') || input.includes('[') || input.includes(']')) return null;
  if (input.includes('.') && !input.includes(':')) return parseIpv4(input);
  if (!input.includes(':')) return null;
  // A trailing ":<digits>" would be a port on a bare literal -- ambiguous
  // with a final group, so only the strict group grammar below decides;
  // parseIpv6Raw rejects anything that is not pure groups.
  const raw = parseIpv6Raw(input);
  if (!raw) return null;
  if ((raw.value >> 32n) === V4_MAPPED_HIGH && (raw.value >> 48n) === 0n) {
    const v4Value = raw.value & 0xffffffffn;
    const octets = [24, 16, 8, 0].map((shift) => String(Number((v4Value >> BigInt(shift)) & 0xffn)));
    return { version: 4, value: v4Value, normalized: octets.join('.') };
  }
  return { version: 6, value: raw.value, normalized: formatIpv6(raw.value) };
}

export interface ParsedCidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
  cidr: string;
}

function maskFor(version: 4 | 6, prefix: number): bigint {
  const bits = version === 4 ? 32n : 128n;
  if (prefix === 0) return 0n;
  return ((1n << BigInt(prefix)) - 1n) << (bits - BigInt(prefix));
}

function formatIp(version: 4 | 6, value: bigint): string {
  if (version === 6) return formatIpv6(value);
  return [24, 16, 8, 0].map((shift) => String(Number((value >> BigInt(shift)) & 0xffn))).join('.');
}

/**
 * CIDR normalization: host bits are zeroed to the network address, a bare
 * IP becomes /32 or /128, illegal prefixes are rejected. Normalizing an
 * already normalized CIDR is a fixed point (idempotent).
 */
export function normalizeCidr(input: unknown): ParsedCidr | null {
  if (typeof input !== 'string' || input.length === 0 || input.trim() !== input) return null;
  const parts = input.split('/');
  if (parts.length > 2) return null;
  const ipPart = parts[0]!;
  let version: 4 | 6;
  let value: bigint;
  let maxPrefix: number;
  if (ipPart.includes(':')) {
    const raw = parseIpv6Raw(ipPart);
    if (!raw) return null;
    // IPv4-mapped network: expressible as an IPv4 CIDR only when the
    // prefix covers the mapped range (/96 or longer).
    if ((raw.value >> 32n) === V4_MAPPED_HIGH && (raw.value >> 48n) === 0n) {
      if (parts.length === 2) {
        if (!/^(0|[1-9][0-9]*)$/.test(parts[1]!)) return null;
        const v6Prefix = Number(parts[1]);
        if (v6Prefix < 96 || v6Prefix > 128) return null;
        version = 4;
        value = raw.value & 0xffffffffn;
        maxPrefix = 32;
        const prefix = v6Prefix - 96;
        const network = value & maskFor(4, prefix);
        return { version, network, prefix, cidr: `${formatIp(4, network)}/${prefix}` };
      }
      version = 4;
      value = raw.value & 0xffffffffn;
      maxPrefix = 32;
      const network = value & maskFor(4, 32);
      return { version, network, prefix: 32, cidr: `${formatIp(4, network)}/32` };
    }
    version = 6;
    value = raw.value;
    maxPrefix = 128;
  } else {
    const v4 = parseIpv4(ipPart);
    if (!v4) return null;
    version = 4;
    value = v4.value;
    maxPrefix = 32;
  }
  let prefix = maxPrefix;
  if (parts.length === 2) {
    if (!/^(0|[1-9][0-9]*)$/.test(parts[1]!)) return null;
    prefix = Number(parts[1]);
    if (prefix > maxPrefix) return null;
  }
  const network = value & maskFor(version, prefix);
  return { version, network, prefix, cidr: `${formatIp(version, network)}/${prefix}` };
}

/** True when the (already normalized or raw) CIDR contains the IP. */
export function cidrContains(cidr: string, ip: ParsedIp): boolean {
  const parsed = normalizeCidr(cidr);
  if (!parsed || parsed.version !== ip.version) return false;
  return (ip.value & maskFor(parsed.version, parsed.prefix)) === parsed.network;
}

/** Stable digest of a rule set: normalize, sort, hash. */
export function rulesDigest(cidrs: readonly string[]): string {
  const normalized = cidrs.map((cidr) => normalizeCidr(cidr)?.cidr).filter((cidr): cidr is string => Boolean(cidr));
  normalized.sort();
  return createHash('sha256').update(normalized.join('\n'), 'utf8').digest('hex');
}

export interface IpPolicySnapshot {
  version: number | null; // null = no policy row exists
  enabled: boolean;
  rules: string[]; // normalized CIDRs
}

const CACHE_LIMIT = 1000;

@Injectable()
export class IpPolicyService {
  private readonly cache = new Map<string, IpPolicySnapshot>();

  private cacheGet(tenantId: string): IpPolicySnapshot | undefined {
    const snapshot = this.cache.get(tenantId);
    if (snapshot) {
      // LRU refresh: re-insert as most recently used.
      this.cache.delete(tenantId);
      this.cache.set(tenantId, snapshot);
    }
    return snapshot;
  }

  private cacheSet(tenantId: string, snapshot: IpPolicySnapshot): void {
    this.cache.delete(tenantId);
    this.cache.set(tenantId, snapshot);
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /** Test/ops visibility into the cache bound. */
  cacheSize(): number {
    return this.cache.size;
  }

  private context(tenantId: string) {
    return { tenantId, userId: SYSTEM_PRINCIPAL_ID };
  }

  /**
   * Decide whether a request from `ip` may proceed for the tenant.
   * Strictly fail-closed on any database failure (see header).
   */
  async decide(tenantId: string, ip: string): Promise<boolean> {
    // SGA-CODE-01: the snapshot reload runs in a REPEATABLE READ transaction,
    // so its policy SELECT and rules SELECT observe ONE committed version
    // even if an administrator commits a new version between the two reads.
    // After loading, the snapshot version is validated against this
    // request's probe: a mismatch means the world moved while loading, so
    // we re-probe and reload instead of ever caching or deciding from a
    // mixed snapshot. After bounded retries, fail closed (deny).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let probe: { version: number; enabled: boolean } | null;
      try {
        probe = await withTenantTransaction(this.context(tenantId), async (tx) => {
          const [row] = await tx.select({
            version: tenantIpPolicies.version, enabled: tenantIpPolicies.enabled,
          }).from(tenantIpPolicies).where(eq(tenantIpPolicies.tenantId, tenantId));
          return row ?? null;
        });
      } catch {
        return false; // probe failed: deny regardless of cache
      }
      const cached = this.cacheGet(tenantId);
      const cacheMatches = cached !== undefined && (probe === null
        ? cached.version === null && cached.enabled === false
        : cached.version === probe.version && cached.enabled === probe.enabled);
      if (cacheMatches) {
        return this.decideFromSnapshot(cached, ip);
      }
      let snapshot: IpPolicySnapshot;
      try {
        snapshot = await withTenantTransaction(this.context(tenantId), async (tx) => {
          const [policy] = await tx.select({
            version: tenantIpPolicies.version, enabled: tenantIpPolicies.enabled,
          }).from(tenantIpPolicies).where(eq(tenantIpPolicies.tenantId, tenantId));
          if (!policy) return { version: null, enabled: false, rules: [] as string[] };
          const rows = await tx.select({ cidr: tenantIpRules.cidr }).from(tenantIpRules)
            .where(eq(tenantIpRules.tenantId, tenantId));
          return {
            version: policy.version, enabled: policy.enabled,
            rules: rows.map(({ cidr }) => normalizeCidr(cidr)?.cidr ?? cidr),
          };
        }, { isolationLevel: 'repeatable read' });
      } catch {
        return false; // snapshot reload failed: deny
      }
      const snapshotMatchesProbe = probe === null
        ? snapshot.version === null && snapshot.enabled === false
        : snapshot.version === probe.version && snapshot.enabled === probe.enabled;
      if (!snapshotMatchesProbe) continue; // never cache a mixed/stale snapshot
      this.cacheSet(tenantId, snapshot);
      return this.decideFromSnapshot(snapshot, ip);
    }
    return false; // no stable snapshot after retries: fail closed
  }

  private decideFromSnapshot(snapshot: IpPolicySnapshot, ip: string): boolean {
    if (!snapshot.enabled) return true;
    const parsed = parseIpLiteral(ip);
    if (!parsed) return false;
    return snapshot.rules.some((cidr) => cidrContains(cidr, parsed));
  }

}
