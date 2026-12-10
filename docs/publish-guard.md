# App publish guard — `POST /apps/{appId}/publish`

Batch 1 segment B (closes P2-01 and NB-G02). The machine-readable copy of the
rules below is the operation description in the OpenAPI document
(`/docs-json`, built from `apps/api/src/openapi.ts` `publishGuardDescription`);
`packages/db/test/batch1-publish-guard.test.cjs` locks that text and the
behaviour verbatim.

## Request fields (names unchanged)

| field | required | meaning |
|---|---|---|
| `expectedBaseVersion` | optional | published version the caller reviewed the impact against |
| `expectedImpactDigest` | optional | `impactDigest` from `POST /publish/impact` the caller reviewed |
| `acknowledgeLowRiskUnknowns` | optional (array of unknown ids) | low-risk unknowns the caller has confirmed |

## Order of checks (all against the impact recomputed server-side)

1. **Stale guard.** A *supplied* `expectedBaseVersion` that differs from the
   published version, or a *supplied* `expectedImpactDigest` that differs from
   the recomputed digest → `409 { staleImpact: true, impact }`.
2. **Blocking unknowns** (unchanged, unconditional) → `409 { blockingUnknowns, impact, problems }`,
   regardless of guard or acknowledgements.
3. **Low-risk acknowledgement (P2-01, new rule).** When the impact contains
   low-risk unknowns, `acknowledgeLowRiskUnknowns` must name every one of them
   by `id`. Missing or partial acknowledgement → `409 { unacknowledgedUnknowns, impact }`,
   where `unacknowledgedUnknowns` lists exactly the items still not acknowledged
   (`id`, `level`, `category`, `object`, `message`). This applies **whether or
   not the guard was supplied** — the former `guardSupplied` condition is gone.
   Extra ids that are not current low-risk unknowns are ignored.

The front end lists each unacknowledged item by name (form designer impact
panel highlights the items named in the 409; the settings-tab publish shows
the same impact panel instead of a bare error).

## NB-G02 ruling — guard fields stay OPTIONAL (maintained)

**Ruling: maintain.** `expectedBaseVersion` and `expectedImpactDigest` remain
optional; omitting them is not refused.

**Grounds under the batch 1 rules (after P2-01):**

1. Every gate that protects business data from an unreviewed publish is now
   unconditional and independent of the guard: blocking unknowns always refuse
   (B-M01, unchanged) and, with P2-01, every low-risk unknown must be
   acknowledged item by item even without a guard. Before P2-01 an omitted
   guard skipped the low-risk gate — that was the substantive weakness behind
   NB-G02, and P2-01 removes it.
2. What the guard still adds is optimistic concurrency only: proof that the
   draft being published is the one the caller reviewed. A caller that omits
   it has, by definition, not bound itself to a reviewed snapshot; making the
   field mandatory would only force such callers to fetch `/publish/impact`
   and echo the digest back mechanically — no additional review happens, so
   no substantive protection is gained.
3. Mandatory guard fields would break the existing guard-less publish paths
   (settings-tab publish, condition-search "save as view", API clients and the
   regression helper `publish()`), each of which is still fully covered by
   gates 2 and 3.

**Degraded semantics when the guard is omitted (explicit):** an omitted guard
field is not checked at all. The server publishes the live draft as it stands
at publish time; the caller forfeits stale-confirmation protection — a draft
edited (by anyone) after the caller looked at it is **not** detected and is
published as is, subject only to gates 2 and 3. Supplying only one guard field
checks only that field. Omitting the guard never relaxes gate 2 or gate 3.

Clients that show an impact statement to a person (the form designer) must
supply both guard fields; they do.
