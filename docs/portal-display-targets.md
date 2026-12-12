# Portal display targets (BATCH3-C X-W1)

The Wide-course portal extension controls, per portal item, which
users may see the item. This document is the native contract
(BATCH3-DECISIONS-20261212 §8.2).

## Item classes

| Official class | Native form |
| --- | --- |
| Application | `item_kind = 'app'` |
| Space | `item_kind = 'space'` |
| Announcement | `item_kind = 'announcement'` |
| Todo | A type under announcements: `tenant_announcements.kind = 'todo'`, rendered with a Todo badge on the announcement surface |

## Semantics

- An item with **no** rows in `portal_display_targets` is visible to
  everyone (the default).
- An item with rows is visible only to callers matching at least one
  row. Matching follows the space-membership semantics:
  - `user`: the caller is that user;
  - `group`: the caller belongs to that member group;
  - `organization`: the caller's organization equals the target, or —
    with `include_descendants` — the target is one of the caller's
    organization ancestors (a member of a descendant organization
    sees items targeted at an ancestor organization).
- The audience is **view-only**. There is no per-item edit audience:
  editing stays with the existing owners (app managers, space
  admins, tenant administrators for announcements).
- Items outside the caller's audience are omitted entirely from
  portal reads — never rendered, never counted — so their existence
  does not leak.
- **Tenant administrators bypass targeting on portal read paths.**
  They manage the targets, and hiding items from them would make the
  management surface lie. The bypass is a management privilege, the
  same posture as the announcement administration surface.
- Guests have an empty principal set: they only ever see untargeted
  items.

## Where filtering applies

Portal surfaces only — the item surfaces themselves are untouched:

- the announcement feed (`GET /announcements` and the announcements
  widget, published source);
- the app-grid widget (published source);
- the space-list widget (published source).

The draft source of widget data is the administrator editor surface
and is **not** filtered.

## Administration

`GET /portal-display-targets` (overview), `GET
/portal-display-targets/item`, and `PUT /portal-display-targets`
(replace one item's audience atomically) are tenant-administrator
only. The Web surface is the "表示対象" panel in the portal manager.
Every replacement writes a `tenant_audit_events` row with action
`portal.display_target.update`.

## Categories

Applications are classified by the existing application groups
(the app-grid widget already filters and groups by them). Spaces
carry a free-text `spaces.category`; the portal space list groups
by it, uncategorized spaces last. Announcement/Todo items have no
category in the official model and none is added.
