-- 0138: CORE-B9 item 3 (audit U-06 / B3 section 7 item 3): per-space
-- application ordering becomes persistable. Until now the space app
-- list had no order column at all (the settings note honestly said the
-- order was fixed), so the design contract's drag reorder in space
-- settings app management had no data source. NULL = never ordered by
-- a space manager; ordered lists sort NULLS LAST, then name, then id
-- (the pre-B9 deterministic order for unordered apps).
ALTER TABLE "apps" ADD COLUMN "sort_order" integer;
