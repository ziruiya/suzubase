# Organization advance scheduling (X-S8)

Tenant administrators can prepare an organization change set in advance and
have it take effect at a pinned future instant, instead of editing the live
organization tree by hand at the moment of a reorganization.

## Model

A reservation (`organization_reservations`, migration 0095) holds:

- **Baseline snapshot** — the organization tree (id, name, parent, code),
  member relations (organization, member kind, deactivation status, group
  assignments) and groups, captured at creation. It is evidence for
  conflict detection only; live data is never overwritten from it.
- **Structured operation set** — edited while the reservation is `DRAFT`:
  - `createOrganization` (with a client `ref`, an optional explicit code,
    and a parent given as an existing organization id or an earlier `ref`)
  - `renameOrganization`, `moveOrganization` (parent may be an earlier `ref`)
  - `deleteOrganization` (the protected delete: blocked while the
    organization still has children, members, or directory references)
  - `moveMember` (target may be an earlier `ref`)
  - `setMemberGroups` — replaces the member's whole group set; groups are
    the role-assignment unit, so this is the role-change operation
- **Pinned execution instant** — a UTC `executeAt` plus the tenant time
  zone captured at creation. Changing the tenant default time zone later
  never moves a pinned instant (the time zone source is the tenant system
  time zone shared with the X-M1 definition).

Out of scope by design: user account creation, physical deletion,
deactivation, and password changes. The existence of a reservation does
not lock live organization editing; conflicts are resolved at execution.

## Lifecycle

`DRAFT → SCHEDULED → APPLYING → APPLIED | FAILED`, plus `CANCELED` from
DRAFT/SCHEDULED. At most one active reservation (DRAFT/SCHEDULED/APPLYING)
exists per tenant; history is retained.

Scheduling requires a non-empty, valid operation set and an execution
instant in the future, within one calendar month, at 30-minute
granularity.

## Execution

Manual (`POST /tenant/organization-reservations/:id/apply`) and the
maintenance worker's due scan share one path:

1. **Claim** — the reservation moves to APPLYING under the tenant
   administration lock. A second execution is rejected; a stale APPLYING
   claim (interrupted execution, older than 10 minutes) can be reclaimed,
   which is safe because application is atomic.
2. **Baseline conflict re-check** — every entity an operation depends on
   must still match the creation baseline. Drift on a touched entity
   aborts; unrelated live changes do not block execution.
3. **Full precheck** — the operation set is simulated against live data
   (unknown targets, cycles, protected deletes, code uniqueness), and
   deletes are checked against directory references (ACL, views, records).
4. **Atomic application** — all operations run in one administration
   transaction through the same write paths as interactive organization
   management (`TenantAdminService` Tx entry points, contract ②), so
   audit events and directory reprojection behave identically. Any
   failure rolls back everything; the reservation lands in FAILED with
   the reason recorded, and the creator is notified (in-app SYSTEM
   notification) on both success and failure.

Authorization is re-checked at execution: the audit actor for a scheduled
run is the reservation creator, and if that administrator has since lost
the role, the reservation fails closed instead of applying.

`POST /tenant/organization-reservations/:id/precheck` runs steps 2–3
read-only at any time.
