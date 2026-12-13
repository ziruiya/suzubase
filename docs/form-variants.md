# Form variants (J1 — Web-side scene forms)

A form variant is an alternate record input form for one application:
a subset of the application's fields, laid out with the usual form
layout rows, where each cell may additionally carry a large-control
interface mode for touch-first scenes (field work, counters, tablets).
Variants are defined per app version and travel the normal
draft/publish lifecycle: draft edits are inert until the version is
published, and every mutation is written to the version audit chain
(`app-config.set` with `component: 'formVariants'`).

## Resolution

At runtime (record create/edit form payloads and the write paths),
the caller's variant is resolved against the **published** version:

1. If the `j1-form-variants` feature gate is not usable for the
   caller, no variant exists: definitions answer 404, form payloads
   carry no variant key, and writes are not restricted. Switching the
   gate off never deletes definitions; switching it back on restores
   them exactly.
2. Among the version's **enabled** variants, keep those whose
   subjects match the caller (see below).
3. The winner is the first by **priority ascending**, ties broken by
   **creation order** (created_at, then id).
4. No match → the standard form, byte-identical to the pre-variant
   behavior.

Subject matching mirrors the ACL subject semantics: `everyone`
matches tenant members (not guests), `user` matches the caller's user
id, `organization` matches the caller's organization, `group`
matches the caller's group memberships.

**Subject-based resolution is a SuzuBase extension.** kintone Touch
publishes a per-application allowlist for its dedicated app, but no
public mechanism assigning forms per user/group/role; the per-subject
assignment here is our own design and is not claimed to mirror an
official kintone shape.

## Enforcement

Resolution is enforced on the server, not just rendered:

- Create/update payloads that write a record-input field outside the
  resolved variant are refused with 403 (the same shape as a field
  ACL denial). This applies to REST creates and updates, single-field
  (batch) updates, CSV imports and automation writes alike, because
  all of them funnel through the same persistence functions.
- A full update submitted through a variant form **preserves** the
  stored values of fields outside the variant (they behave like
  fields the caller cannot edit).
- History restores are system operations and are not variant-bound.

## Interface modes

| Mode | Field types | Rendering |
| --- | --- | --- |
| (standard) | any | the existing control |
| `large-choice` | radio, select, checkbox, multiselect | large toggle cards (min 64px targets) |
| `count` | number | − / ＋ stepper, optional per-cell `step` |
| `signature` | attachment | handwriting canvas → PNG → the standard attachment upload channel |

## Differences from kintone Touch

- The settings surface is the PC Web form designer (a variants panel
  next to the canvas), not a separate mobile app; there is no
  per-application license allowlist — any app may define variants,
  gated only by the tenant feature gate.
- No native shell: variants render in the responsive Web UI
  (large targets, tablet-width layout). There is no QR/barcode
  input, no photo annotation, no OCR and no voice input in this
  batch: those are capture features of a native shell, which the
  batch ruling (plan B) explicitly excluded; the Web shell keeps the
  existing camera attachment input instead.
- Variants cover the record **input form** only: no per-variant
  process, comment or list-view switching.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /apps/{appId}/draft/form-variants` | list draft definitions (app managers; 404 while the gate is unusable) |
| `POST /apps/{appId}/draft/form-variants` | create a draft variant (201; 422 on unknown field, missing required field, or incompatible interface mode) |
| `PUT /apps/{appId}/draft/form-variants/{variantId}` | replace a draft variant (same validation) |
| `DELETE /apps/{appId}/draft/form-variants/{variantId}` | delete a draft variant |
| `GET /apps/{appId}` | gains an additive `formVariant` key when a variant resolves for the caller |
| `GET /apps/{appId}/records/{recordId}/form` | gains an additive `editForm` key when a variant resolves; the detail payload stays the standard form |
