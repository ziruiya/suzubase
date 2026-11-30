-- R6B follow-up: the runtime role holds column-scoped UPDATE grants on
-- apps; the two R6B columns need their grant (same pattern as 0058).
GRANT UPDATE (group_id, bulk_delete_enabled) ON apps TO suzubase_runtime;
