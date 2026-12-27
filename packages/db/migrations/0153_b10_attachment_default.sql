-- B10 (migration 0152): raise the product default for the per-app
-- attachment size limit from 1 MiB (1048576) to 8 MiB (8388608).
-- U-07 real-device evidence: an ordinary phone photo (3.6 MB) was
-- rejected out of the box with "File exceeds the application size
-- limit"; the same photo uploaded fine once the app limit was set to
-- 8 MiB. SET DEFAULT only affects rows inserted afterwards -- existing
-- apps keep whatever attachment_max_bytes they already store.
ALTER TABLE "apps" ALTER COLUMN "attachment_max_bytes" SET DEFAULT 8388608;
