# Member deactivation — three states, two phases

B2-B segment 1 (contract ② foundation, U-01 ruling; closes the U-15 gap),
written down in segment 1b. This document is the in-repository design record
for member deactivation. Code: `apps/api/src/tenant-admin.ts`
(`TenantAdminService.disable` / `revokeAccess` / `transferResponsibilities` /
`resolveTransfer` / `reactivate` / `transferExceptions`),
`apps/api/src/member-deactivation.ts` (settlement shared with the workflow
runtime), migration `packages/db/migrations/0096_member_deactivation_states.sql`.
Tests: `packages/db/test/b2b-seg1-deactivation.test.cjs`,
`packages/db/test/b2b-seg1b-redaction.test.cjs`,
`test/browser/b2b-seg1-deactivation.test.cjs`.

## 1. Three states

`tenant_members.status`:

| status | access | meaning |
|---|---|---|
| `active` | yes | normal member; `disabled_at IS NULL` |
| `deactivation_pending_transfer` | **no** | access already revoked; at least one responsibility item still waits for handover |
| `inactive` | **no** | access revoked and nothing left to hand over |

The database enforces `status = 'active' ⇔ disabled_at IS NULL`
(`tenant_members_status_access_check`), so the access marker and the state can
never disagree. The directory shows the pending state as 待转交.

Transitions:

- `active → deactivation_pending_transfer` — `POST /tenant/users/{id}/disable`
  (phase 1 always runs first).
- `deactivation_pending_transfer → inactive` — automatically, as soon as no
  responsibility item is left (`finalizeIfSettled`), whichever path removed the
  last item. `disable` with nothing to hand over ends in `inactive` within the
  same request.
- `deactivation_pending_transfer | inactive → active` —
  `POST /tenant/users/{id}/reactivate`. Access returns for **new sign-ins
  only**: the session version bumped at deactivation keeps old sessions dead,
  and revoked API tokens / OAuth grants stay revoked. Open exception items are
  closed with resolution `reactivated`; the member is responsible again.
- A repeated `disable` on a non-active member is idempotent (no second queue
  row, no second notification).

## 2. Two phases

### Phase 1 — access revocation (immediate, never blocked)

`TenantAdminService.revokeAccess`, in the caller's transaction:

- `disabled_at` set, status → `deactivation_pending_transfer`;
- `session_version + 1` (every issued session dies);
- personal API tokens issued by the member revoked (`revoked_at`);
- OAuth grants of the member revoked, their access/refresh tokens revoked,
  unused authorization codes consumed;
- directory management tokens (`sbd1_`, B2-B seg2 / X-S5) issued by the member
  revoked (`revoked_at`); verification additionally requires the issuer to be
  an active tenant administrator;
- SCIM tokens (`sbs1_`, B2-B seg3 / X-S6) issued by the member revoked, and a
  pending local sign-in invitation of the member revoked (receipt keys
  `scimTokens`, `localLoginInvitations`);
- client certificates (Batch2-A X-S1, hooked in at the B2-B merge per
  ruling 2): revoked in the same transaction (`revoke_reason =
  member_disabled`); the receipt's `clientCertificates` reports the real
  revoked count;
- audit `member.access_revoked` with the receipt.

The response reports success only after these rows are written. Pending work
**never** delays or blocks phase 1.

`revokeAccess` is the single merge point for credential revocation on member
deactivation (see §5, ruling 2).

### Phase 2 — business-responsibility handover

Responsibility items = **active workflow assignments on live records** held by
the member (`remainingAssignments`). Nothing else is a responsibility item
(see §5, ruling 3).

- **Preset transferee** (`tenant_members.transferee_user_id`, set explicitly by
  an administrator via `PUT /tenant/users/{id}/transferee`). Valid only while it
  is an active ordinary human member other than the departing user; never
  derived from the admin role.
- Valid preset transferee → each item is moved automatically
  (`workflow-reassigned` event, reason `member-deactivation-transfer`; history
  kept). An item the workflow refuses goes to the queue as `transfer_rejected`.
- No / unavailable preset transferee → every item goes to the management
  exception queue (`no_preset_transferee` / `preset_transferee_unavailable`).
- The task itself is never deleted, never reassigned implicitly, and **no
  administrator is ever picked as a default recipient**. Until handled, the
  assignment stays with its original responsible subject.
- Audit `member.responsibility_transfer`.

## 3. Management exception queue

Table `member_transfer_exceptions` (one row per member × record item).

- On queueing, every active tenant administrator gets a SYSTEM notification
  (`MEMBER_TRANSFER_EXCEPTION`).
- `GET /tenant/member-transfer-exceptions?status=&userId=` — the admin status
  surface (directory tab 引き継ぎ例外).
- `POST /tenant/users/{id}/transfer` `{ toUserId, exceptionIds? }` — the
  administrator chooses the recipient explicitly; resolution `transferred`,
  `resolvedToUserId` recorded. Failures stay open as `transfer_rejected`.
- Items that leave the member through the ordinary workflow paths (handoff,
  reassign, action, repair) are closed by `settleAssignmentChange`
  (`transferred` for a reassign, otherwise `handled_elsewhere`); items whose
  record was deleted are closed as `handled_elsewhere` at the next settlement.
- **Redaction.** An administrator sees app name, record id and record number of
  an item only with view access to that app and record (same rule as the
  disable preview). Otherwise the item is still listed and actionable by its
  exception id, but `appName`, `recordId`, `recordNo` are `null` and
  `restricted: true`. Locked by `B2B-S1b-01`. (The `appId` itself is still
  returned in the current implementation.)
- The disable preview (`GET /tenant/users/{id}/disable`) lists only the items
  the administrator can view and flags `restricted` when some are hidden; the
  hidden count never blocks the deactivation.

## 4. T1 补充条款（U-01）：访问停权与业务责任交接分离

**位置说明。** T1 条款正本不在本仓库：它属于 Matrix 正本体系（仓库根
`MATRIX_FINAL_STATUS.md` 所指向的 Matrix 正本），由仓库外管理。本节只是该补充
条款在仓库内的落点记录，供代码与用例对照；**本文件不是 T1 正本，不冒充 T1 正本
本身**。两者冲突时以仓库外 T1 正本为准，并回改本节。

**补充条款正文（U-01 裁定）：**

1. 成员停权分两阶段，且两阶段分离：**访问撤销**（第一阶段）与**业务责任交接**
   （第二阶段）是两件事，不得合并为一个原子前提。
2. 第一阶段立即生效：登录拒绝、全部会话失效、该成员签发的个人 API Token 与
   OAuth 授权/令牌主动撤销；撤销成功以权威行落库为准。
3. **待办转交不阻断停权**：成员名下仍有未完成的工作流待办时，访问撤销照常执行，
   不得以“有待办”为由拒绝或推迟停权。
4. 第二阶段：有效的预设转交人则自动转交；无预设或预设失效则进入管理异常队列并
   通知全体在职管理员；不删除任务、不默认由管理员接手、保留原责任主体与历史。
5. **三态语义**：`active`（有访问）→ `deactivation_pending_transfer`（已无访问、
   仍有待转交项）→ `inactive`（已无访问、无待转交项）。“待转交”只表示责任交接未
   完结，不表示仍有任何访问能力。管理员可将后两态重新启用，仅对新登录生效，已撤销
   的凭据不复活。

## 5. Boundaries (driver rulings, segment 1b)

- **Ruling 2 — client certificates.** (Pre-merge state: no client-certificate
  entity existed in this code base, so the revocation receipt reported
  `clientCertificates: 'not-applicable'`; that was accepted for the branch.)
  At the B2-B merge, X-S1 was hooked into `revokeAccess` in the same
  transaction exactly as this ruling requires, and the receipt now reports
  the real revoked count. `revokeAccess` is
  the single revocation merge point for member deactivation. When X-S1
  (client-certificate revocation) is merged it **must** hook into this entry,
  in the same transaction, and replace `not-applicable` with the real result
  (contract ①); a parallel revocation path is not allowed. The same note sits
  in code at `member-deactivation.ts` (header) and `revokeAccess`.
- **Ruling 3 — records created by the member.** Only active workflow
  responsibility items (待办) are handover items. Being the creator of a record
  is attribution/history, not responsibility: the disable preview lists those
  records (`records`) for information, but they are never queued, never
  transferred, and never block the move to `inactive`.
- **Ruling 4 — unvoted countersign seats.** This batch keeps the existing
  scope: a departed member's unvoted countersign seat is handled through the
  existing countersign reassign interface
  (`POST /apps/{appId}/records/{recordId}/workflow/countersign/{instanceId}/reassign`,
  plus `on-behalf`). Deactivation does not add separate handling for it in this
  batch; extending the handover to countersign seats is out of scope here.
- Scope: identity-governance path only (`TenantAdminService`, behind the
  SessionGuard merge point); no parallel authentication stack.
