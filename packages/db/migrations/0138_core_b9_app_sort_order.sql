-- 0138: CORE-B9 item 3 (audit U-06 / B3 section 7 item 3): per-space
-- application ordering becomes persistable. Until now the space app
-- list had no order column at all (the settings note honestly said the
-- order was fixed), so the design contract's drag reorder in space
-- settings app management had no data source. NULL = never ordered by
-- a space manager; ordered lists sort NULLS LAST, then name, then id
-- (the pre-B9 deterministic order for unordered apps).
ALTER TABLE "apps" ADD COLUMN "sort_order" integer;--> statement-breakpoint
-- apps uses column-level UPDATE grants for suzubase_runtime (see 0006
-- and successors); the reorder endpoint updates through the runtime
-- role, so the new column needs its own grant or every reorder fails
-- with 42501 (caught by the B9-3 db test, fixed in place before merge).
GRANT UPDATE ("sort_order") ON "apps" TO suzubase_runtime;
