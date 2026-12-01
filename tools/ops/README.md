# tools/ops — server-side operations tools

These tools run **only on the server, as root**. They are not part of the
application image's request path and must never be exposed over HTTP.

## disable-ip-policy.mjs — IP restriction emergency recovery

Disables one tenant's IP restriction policy (R7 sub-gate A) when the
tenant administrator has locked themselves out (or the allowlist is
otherwise wrong) and can no longer reach the management API.

```sh
node tools/ops/disable-ip-policy.mjs --tenant <tenant-uuid> --reason "<why>"
```

- Permissions: this directory and the script are mode `0700`/`0700`
  territory — keep `tools/ops` readable only by root on the server
  (`chmod 700 tools/ops disable-ip-policy.mjs` after deployment), and run
  it as root (or via sudo, which is recorded).
- Connection: `ADMIN_DATABASE_URL` from the environment (the same
  convention as `tools/backup`). The ops audit log path is
  `SUZUBASE_OPS_LOG` (default `/var/log/suzubase-ops.log`).
- The tool can only **disable** a policy (`enabled=false`, `version+1`).
  It cannot add, remove, or edit allowlist rules; fixing the list itself
  is done afterwards through the normal management API.

### Runbook

1. Confirm the lockout is real: the tenant's requests return 403 while
   the policy is enabled and the caller's IP is not on the allowlist.
2. Run the tool with a concrete `--reason` (ticket / incident reference).
   It first appends an **intent** line (with a fresh `operationId`) to
   the ops log — if the log cannot be written, it aborts and changes
   nothing.
3. The policy change and a `tenant_audit_events` row
   (`action='ip_policy.recovery_disable'`, actor = the tenant system
   principal `00000000-0000-0000-0000-0000000000a1`, detail carrying
   `operationId`, OS user, sudo user, hostname, reason, and the version
   before/after) commit in **one transaction**. If the audit insert
   fails, the transaction rolls back and the policy stays in force.
4. After commit, a **result** line with the same `operationId` is
   appended to the ops log. Reconcile afterwards: intent line, result
   line, and the tenant audit row must all carry the same
   `operationId`.
5. Exit codes: `0` = disabled and the result line was logged; `1` = NOT
   disabled (database unavailable, audit failure, unwritable intent log)
   and the message says “policy NOT disabled”; `3` = the database
   **committed** (the policy IS disabled) but the post-commit result log
   line could not be written — the output states the commit, carries the
   `operationId`, and asks for manual reconciliation against the tenant
   audit trail. It never reports a committed disable as “not disabled”.
   When a COMMIT outcome is uncertain, the tool queries the tenant audit
   trail by `operationId` to determine the actual state before reporting.
   The tool also refuses to run as a non-root user in-process
   (`process.geteuid()`), regardless of file permissions.
   Do not retry blindly — read the ops log first.
6. Tell the tenant administrator to sign in and re-configure the
   allowlist from the IP制限 panel; re-enabling is their action, not
   this tool's.
