# Tenant feature gates (アップデートオプション)

SuzuBase can hold a feature back per tenant, release it to everyone, or
open it as a preview for tenant administrators first — the mechanism
kintone exposes as update options. Gates are a pure availability layer:
switching a feature off never deletes or locks the feature's data, and
switching it back on restores the feature exactly as it was.

## States

| State       | Meaning                                             | Usable by          |
| ----------- | --------------------------------------------------- | ------------------ |
| `available` | Released.                                           | Every member.      |
| `deferred`  | Held back (not yet released to this tenant).        | Nobody.            |
| `preview`   | Early access.                                       | Tenant administrators only (guests and disabled members excluded). |

Every feature has a **factory state** defined in the code registry
(`FEATURE_GATE_REGISTRY` in `apps/api/src/feature-gates.ts`). A tenant
with no override row follows the factory state. Setting an override
replaces it for that tenant only; clearing the override (sending
`state: null`) returns the tenant to the factory state.

Features that already shipped to everyone are **not** retroactively
gated: they simply have no registry entry and stay available. The
registry only lists features that genuinely need a staged rollout.
The AI feature settings (`ai_feature_settings`, per-feature AI model
configuration) are a separate mechanism and are not affected by gates.

Per-user restrictions (limiting a feature to specific users) are not
part of this mechanism.

## API

All endpoints require an authenticated tenant session.

- `GET /tenant/feature-gates` — tenant administrators only. Lists every
  registered feature with its factory state, the tenant override (or
  `null`), and the resulting effective state.
- `GET /tenant/feature-gates/availability` — any member. Lists each
  feature's effective state and whether the caller may use it.
- `PUT /tenant/feature-gates/:featureId` — tenant administrators only.
  Body: `{ "state": "available" | "deferred" | "preview" | null }`.
  Unknown feature ids are rejected with 404; invalid states with 400.

Every state change (including clearing an override) is written to the
tenant audit log as `feature-gate.state.update` with the previous and
new override values.

## Storage

Overrides live in `tenant_feature_states` (migration 0112), one row per
(tenant, feature). The set of valid feature ids is enforced against the
code registry in the service layer, so registering a new featurable
unit never needs a migration.
