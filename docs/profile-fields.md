# User profile custom fields (X-S7)

Tenant administrators can define custom fields on member profiles.
This page records the contract and, for every rule, whether it mirrors
the reference product (kintone ユーザーのカスタマイズ項目) or is a
SuzuBase house decision. The evidence base is
`XS7-U08-EVIDENCE-20261213.md` (official documentation, API references
and a live trial tenant); the frozen scope is BATCH2-DOCS-FREEZE §3
X-S7 plus the ledger rulings of 2026-12-13.

## Field types

| Type | Status |
| --- | --- |
| SINGLE_LINE_TEXT （文字列1行） | Official type (one of exactly two) |
| USER_SELECT （ユーザー選択） | Official type (one of exactly two) |
| NUMBER （数値） | **SuzuBase extension** — the official product has no numeric profile field |
| DATE （日付） | **SuzuBase extension** — the official product has no date profile field |

The official set is exactly the two rows marked official; the two
extensions exist so that structured values (amounts, dates) do not
have to be squeezed into free text. NUMBER values are stored as exact
decimals and returned as their canonical numeric string; DATE values
are `YYYY-MM-DD` calendar dates. A single-line text value is capped at
1,000 characters (house limit; the official product publishes none).

## Visibility

`visibility` is a two-value domain, mirroring the official 公開/非公開：

- PUBLIC (default, mirroring the official creation-screen default):
  any signed-in member of the tenant can read the value.
- PRIVATE: the value is returned only to the member themself and to
  tenant administrators. For every other member the field does not
  appear at all, on screens or through the API — the field's existence
  is not disclosed either (this matches the official matrix, where a
  non-public value is obtainable only by the user themself and the
  common administrator). Directory API reads use a management
  credential and therefore include PRIVATE values, in the
  common-administrator position.

## Self-edit permission （ユーザーによる変更）

Each field carries a `userEditable` switch (default on, mirroring the
official default):

- On: the member may set their own value.
- Off: only an administrator may set the value; the member's own write
  is refused (403) and the profile screen renders the value read-only.

Administrators can always write any member's value. This switch
governs custom fields only; the edit permission of the built-in
profile items (name, email, …) lives on the session profile surface
and is a separate contract.

## Immutability of type and code — house rule

**A field's type, once created, never changes, and neither does its
external code.** This is a SuzuBase house rule: it was adopted because
no official statement either way could be found (the official
documentation and help were searched exhaustively; see the evidence
file §5), and silently re-typing a field would corrupt the meaning of
every stored value. To change a type, archive the field and create a
new one. The API rejects an update carrying `type` or `code` with
`profile_field_type_immutable`; the administration UI offers no type
editor at all.

The external `code` is the adaptation-layer key for API consumers
(mirroring the official API, which addresses fields by code); inside
SuzuBase everything references the immutable `profile_field_id`.

## Deletion is archive-only

Fields are never physically deleted (mirroring the frozen scope:
values and workflow history must survive). Before archiving, the
administrator is shown the reference listing (how many members hold a
value, and whether the field is a workflow assignee source). Archiving
a field that still holds values requires an explicit confirmation;
the values stay in the database and the field disappears from profile
screens and reads.

## Limits

At most 50 active fields per tenant (the official measured cap).

## Workflow assignees

Only a USER_SELECT field that an administrator explicitly flags as a
workflow assignee source (`workflowAssignee`) may name a workflow
assignee (for example "the member's manager"). Profile fields are not
wired into the record ACL subject resolution in this batch, and
profile search honours the visibility rule above. Historical workflow
events keep the assignee resolved at the time, per the frozen scope.

## Surfaces

- Administration: Directory → Profile fields tab;
  `GET/POST /tenant/profile-fields`, `PATCH /tenant/profile-fields/:id`,
  `POST /tenant/profile-fields/reorder`,
  `GET /tenant/profile-fields/:id/references`,
  `POST /tenant/profile-fields/:id/archive`.
- Member profile: People profile screen;
  `GET /profile/custom-fields` (own), `GET /users/:userId/custom-fields`
  (viewer-relative), `PUT /users/:userId/custom-fields/:fieldId`.
- Directory API: `GET /directory/users/:id` carries `customFields`
  (management view, PRIVATE included).
