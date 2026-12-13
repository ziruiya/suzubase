# External public forms (J2)

Public forms let people **without an account** submit information into
an application. A submission never becomes a record directly: it lands
in a quarantine inbox and only becomes a record when a reviewer who
holds the application's *create* grant imports it.

Implemented by migration `0117_j2_public_forms` and
`apps/api/src/public-forms.ts`; frozen by
`J2-CONSTRUCTION-BRIEF-20261213` (ledger rulings U-J-05, U-J2-01..07).

## The three gate layers (plus the platform gate)

A form is reachable only while **all** layers are open. Closing any
layer hides the public surface without deleting anything.

| Layer | Where | Default | Who operates it |
|---|---|---|---|
| 0. Feature gate `j2-public-forms` | Directory → Feature gates | `deferred` (off) | Tenant administrator sets the tenant state to `available` |
| 1. Tenant switch | Directory → Public forms → *Enabled* (`public_form_tenant_settings.enabled`) | off | Tenant administrator |
| 2. Allowed applications | Directory → Public forms → *Allowed apps* (`allowed_app_ids`) | empty | Tenant administrator |
| 3. Form switch | App settings → Public forms → *Enabled*, plus acceptance window and submission cap on the form itself | off | Application manager |

Operating procedure to open a form:

1. Directory → Feature gates: set `j2-public-forms` to **available**
   (preview lets tenant administrators configure ahead of launch; the
   public path itself still answers 404 until the state is
   `available`).
2. Directory → Public forms: tick **Enabled** and tick the
   applications that may publish forms, then save.
3. Open the application → Settings → **Public forms**: create a form,
   choose the fields to publish, tick **Enabled**, and copy the public
   URL (`/public/forms/<token>`). The token can be regenerated at any
   time; the old URL stops working immediately.

Refusals are deliberately opaque: an unknown token, a soft-deleted
form, or any closed layer above layer 3 answers **404**; a form that
exists but is disabled, outside its acceptance window, or at its
submission cap answers a generalized **403 `not_accepting`** that does
not reveal which condition applies.

## What can be published

Only **input fields of the published schema** can be selected:
text, multiline, rich text (sanitized by the existing pipeline),
number, radio, checkbox, select, multiselect, date, time, datetime,
url, phone, email, attachment, and tables (their publishable
subfields). Lookup, related-record, calculation/formula, auto-number,
record-number and system fields can never be selected, and neither can
user / organization / group selectors — those would expose the tenant
member directory to anonymous visitors.

## Submission flow and abuse controls

`GET /public/forms/:token` returns the minimal definition (title,
description, field labels/types/options/required, Turnstile site key).
`POST /public/forms/:token/files` stages one attachment;
`POST /public/forms/:token/submissions` submits. Both POSTs require a
Cloudflare Turnstile token in the `x-turnstile-token` header and are
**fail-closed**: with no platform secret configured, every POST is
refused. Rate limits (10-minute windows): 10 writes per form×IP,
60 per form, 30 per IP across forms; the definition GET is limited
per IP. Acceptance limits: `starts_at`/`ends_at` window and
`max_submissions`, counted over submissions whose status is not
`discarded`.

Staged attachments obey the target application's own attachment
settings (max bytes, max count, allowed MIME types with signature
checks). They are owned by the tenant's system principal, bound to the
issuing form, and expire after 24 hours if no submission consumes
them.

The public controllers inject no session or token service, answer
with `Cache-Control: no-store`, and the public path is exempt from the
tenant IP allowlist (X-S1) and the shared-secret BASIC gate (X-S2) —
both are incompatible with anonymous access (ruling U-J2-06); the
four switches above are the shut-off path. Submitters receive no
auto-reply mail (ruling U-J2-04) and can never read, edit, or withdraw
a submission.

## The quarantine inbox (U-J-05)

Submissions are stored in `public_form_submissions` with
`status='pending'`. The inbox lives in App settings → Public forms and
is fenced by the application's **create** grant: members without it
get 403 on list, detail, approve and discard alike.

- **Approve** imports the submission through `RecordService` with
  source `import`; the record's creator is the reviewer, which —
  together with the source marker — is the provenance trail. Staged
  files are attached to the new record in the same transaction. If
  the application schema drifted after submission (field deleted,
  type changed, new required field), approve answers **422** and the
  submission stays `pending`.
- **Discard** purges the payload immediately (`data` becomes `{}` and
  staged file bytes are deleted); only the metadata row and the audit
  entry remain.
- **Expiry**: a submission left pending for 180 days is expired by
  the maintenance worker with the same payload purge. Discarded and
  expired metadata rows are physically deleted after 90 days.

Every step is audited in the tenant audit trail:
`public_form.settings.updated`, `public_form.created`,
`public_form.updated`, `public_form.deleted`,
`public_form.token_regenerated`, `public_form.submission.received`
(actor = system principal; carries the submitter IP, never field
values; rate-limit refusals are recorded throttled with
`result: 'rate_limited'`), `public_form.submission.imported`,
`public_form.submission.discarded`, `public_form.submission.expired`.
A new submission also posts a notification-center entry to the
application's managers (title names the form; no field values).

## Differences from the official kintone form

| Aspect | kintone （外部公開フォーム） | SuzuBase (this feature) |
|---|---|---|
| Submission destination | Stored **directly as a record** | **Quarantine inbox**; a reviewer imports it (deliberately stricter, U-J-05) |
| Enablement layers | Update options → 外部公開フォーム管理 → per-app permission | Feature gate → tenant switch + allowed apps → per-form switch (mirrors the official three layers) |
| Trial availability | Not available during the trial period | Governed by the same gate layers; no separate trial rule |
| Form restrictions (window, cap, rate limits) | Not published by the vendor | Own ruled values (U-J2-02): window/cap per form, 10/60/30 per 10 minutes |
| Attachments | — (not published) | Allowed, staged in quarantine under the app's attachment settings (U-J2-03) |
| Auto-reply mail to submitter | — (not published) | Not implemented (U-J2-04) |
| Retention of rejected submissions | — (no quarantine concept) | Payload purged at discard/expiry; metadata kept 90 days (U-J2-05) |
| Embedding (iframe) | — | Not in the first version (U-J2-07) |
