-- 0137: CORE-B9 item 1 (audit U-06 / B3 section 7 item 1): spaces gain a
-- real description column. Until now the space settings basic tab and the
-- portal space cards had no honest data source for a space description
-- (only `category`, a <=60 char portal grouping label, which the B3 review
-- explicitly refused to pass off as a description). Existing rows default
-- to the empty string (no description written yet).
ALTER TABLE "spaces" ADD COLUMN "description" text DEFAULT '' NOT NULL;
