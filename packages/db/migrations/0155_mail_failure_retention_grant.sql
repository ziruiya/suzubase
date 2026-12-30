-- Perfection D4 fix (migration 0155, journal idx 143):
-- pruneMailFailureRetention (apps/api/src/audit-retention.ts, worker
-- cycle) deletes mail_send_failures rows past the 90-day retention
-- under the runtime role, but 0102 granted suzubase_runtime only
-- SELECT, INSERT on this table -- every retention run failed with
-- permission denied (42501), the failure was logged and swallowed,
-- and the table grew without bound. Grant the missing DELETE.
GRANT DELETE ON "mail_send_failures" TO suzubase_runtime;
