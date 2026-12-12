# Audit egress surfaces (B2-G X-S9)

The tenant audit trail (`tenant_audit_events`, read through the admin
audit surface and the SIEM pull stream) records **egress**: every path
by which tenant data leaves the system boundary in bulk or as a file.
Before B2-G, six egress surfaces wrote no audit entry. They are now
covered as follows.

| Surface | Action | When written | Detail |
| --- | --- | --- | --- |
| Record CSV export (plain or attachment bundle) | `record.csv.exported` | After the payload is fully assembled | `rows`, `attachments`, `bundle` |
| Attachment download | `record.file.downloaded` | After the authorized read succeeds | `variant: 'file'`, `bytes` |
| Attachment thumbnail | `record.file.downloaded` | After the thumbnail is served | `variant: 'thumbnail'`, `size`, `bytes` |
| Record delete (single) | `record.deleted` | After the delete commits | `appId`, `recordNo` |
| Record restore (single) | `record.restored` | After the restore commits | `appId`, `recordNo` |
| Record history export | `record.history.exported` | After the export file is built | `appId`, `recordNo`, `includeArchived` |
| Application package export — initiation | `app.package_export.created` | Inside the create transaction | `jobId` |
| Application package export — completion | `app.package_export.completed` | Inside the seal transaction (actor = requesting member) | `jobId`, `bytes` |
| Application package export — failure | `app.package_export.failed` | Inside the failure transaction (actor = requesting member) | `jobId`, `error` |
| Application package export — download | `app.package_export.downloaded` | After the checksum verifies | `jobId`, `bytes` |

Accounting rules (frozen by the B2-G main-line ruling):

- **Thumbnails share the attachment-download action** and are told
  apart by `detail.variant`; there is no separate thumbnail action.
- **Package export is accounted at the job level**: initiation plus
  completion/failure (and the actual download). Individual files inside
  the package are not separately audited.
- **Denials** (authorization refusals: `ForbiddenException`, and
  `NotFoundException` in its hiding form) are recorded on the **same
  action** with `detail.result = 'denied'`. No separate denial action
  taxonomy is created; consumers needing a finer split read it from the
  SIEM side. Non-denial failures (export row limits, timeouts, revision
  conflicts, an unsealed package download) are neither successes nor
  denials and write nothing.
- **Bulk delete is not fanned out**: the bulk path keeps its task-level
  audit (`app.bulk_delete.*`); only the single-record controller path
  writes `record.deleted` / `record.restored`.
- Success entries for streamed/file payloads are written **after** the
  payload exists (standalone transaction,
  `writeStandaloneTenantAudit`), so a failed export never leaves a
  false success; an audit-write failure is logged and never masks the
  caller's outcome.

## Division of labour with the record history

`record_events` remains the per-record **content** history (who changed
which field, when — the history the record history screen and the
history export render). The tenant audit trail records the **act of
egress**: who exported that history, whose download took a file out,
who deleted or restored a record. The two trails answer different
questions and neither replaces the other.

## Retention

Both `tenant_audit_events` and `login_events` are retained for
**3 years (1095 days)** — aligned to kintone's audit-trail retention by
B2-G X-S9 difference 2 (the R6B brief's 180/365-day split is
superseded). Enforcement: `pruneAuditRetention` in
`apps/api/src/audit-retention.ts`, run by the maintenance worker in one
transaction for both tables.
