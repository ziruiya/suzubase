# Application governance analysis (B2-D X-W2)

SuzuBase analyzes its own applications' governance posture natively —
no external inventory tool is involved. The official product offers a
configuration inventory with only the latest result (re-running
overwrites); the history, scheduling, rule engine and trend layers
below are the parts that go beyond it.

## Who reads what

- **Collection** runs as a dedicated internal principal,
  `app_governance_analyzer` (`principal_type=system_service`, scoped to
  one tenant). It reads governance **metadata only**: application
  configuration, ACL configuration, field definitions, dependency
  references, aggregate record counts, file byte totals and the X-W8
  statistics store. It never reads record contents, attachment bodies,
  passwords, API tokens or connector secrets, and it never writes
  application data. It does not borrow an administrator session and
  does not use a database superuser: collection runs in ordinary
  tenant transactions under row-level security.
- **Reading** results requires `governance.read`, mapped in this
  product to **tenant administrator** membership. The two authorities
  are deliberately separate: an application manager who is not a
  tenant administrator cannot see governance results — not even the
  name or relationships of applications they do not manage.

All endpoints live under `/api/v1/governance` (overview, apps,
apps/:appId, violations, rules, exemptions, approvals, analysis-runs)
and render in the tenant administration UI.

## Runs

Analysis runs **daily** per tenant (from 02:00 tenant-local time) and
on **manual trigger** (queued; the worker picks the run up). A
per-tenant lock (at most one `running` run) serializes execution, a
run has a 10-minute budget, and one application's failure marks the
run `partial` with the failure recorded in its coverage — it never
loses the other applications' results and never overwrites the last
successful run. Every run records the analyzer version, the rules
version (a hash of the effective rule set) and its coverage
(applications total / analyzed / failures).

## Fact metrics and governance scores

Each run stores a full snapshot per application with two layers:

1. **Fact metrics** — field count, workflow states/actions, record
   count, storage bytes, last record write time and the derived
   **record write inactivity** in days (this surface never uses a
   "dormancy" verdict), ACL entry counts, administrator counts
   (creator + `manage`-granted users, with organization/group grants
   counted separately), everyone-access flags, API token and webhook
   counts, custom-code presence, lookup/related and inbound reference
   counts, the X-W8 daily request count, and the derived risk counters
   (stale user references, orphan integrations, broken references,
   unapproved custom code).
2. **Governance scores** — seven dimensions on a 1–5 scale (structure
   complexity, data scale, permission complexity, external
   integration, customization degree, dependency complexity,
   maintenance activity). Snapshots store the raw metrics, the score,
   the thresholds and the scoring version together, so a score is
   never presented without the numbers and rules behind it.

A metric that cannot be measured is `null` (UNKNOWN), never zero:
rules depending on it evaluate to UNKNOWN for that application and
produce no violation — an unmeasured application is not silently
"compliant" either; the snapshot counts its unknown rules.

## Rules

Rules are declarative: conditions over fact metrics combined with
AND/OR, an optional application/space scope and a severity
(low/medium/high/critical). There is no custom SQL and no scripting,
and rules never modify applications — they only report. Presets:

| Code | Fires when |
| --- | --- |
| `insufficient-admins` | Fewer than two explicit application administrators. |
| `everyone-broad-edit` | Everyone can create, edit or delete records. |
| `stale-user-references` | ACL configuration references deactivated or missing users. |
| `orphan-integrations` | An enabled webhook points at a removed endpoint, or a live API token was issued by a deactivated user. |
| `broken-references` | A lookup/related reference points at a missing application or field. |
| `unapproved-custom-code` | The application has custom code and no governance approval on record. |
| `record-write-inactive` | No record writes for over 90 days (or ever). |

Tenant administrators can adjust preset thresholds/severities/scopes
(overrides), disable presets, define their own rules in the same DSL,
grant **time-boxed exemptions** per rule (optionally per application),
and record **custom-code approvals**. Every change takes effect from
the next run and changes the rules version.

For orientation, the official preset governance thresholds (record
count ≥ 10,000, field count ≥ 30, record/field permission settings
≥ 10, daily API requests ≥ 100, complexity level ≥ 4 on their 0–5
scale, a single or absent administrator, everyone-public) were used
as the cross-check reference when calibrating the presets and score
ladders above; the two scales are this product's own and are labelled
with their version wherever they appear.

## Violation lifecycle

A violation is a single living row per (rule, application):
`detected` → `persisted` on later runs (no repeated alerts) →
`acknowledged` by an administrator, or `exempted` while a time-boxed
exemption is active → `resolved` when the rule stops firing →
`reopened` if it fires again after resolution or after an exemption
lapses. Every transition is kept as an event.

## Retention

Daily full snapshots 90 days; weekly trend snapshots 52 weeks;
violations and their change events 365 days (open violations are
never purged by age); operational audit follows the platform's
three-year audit retention.
