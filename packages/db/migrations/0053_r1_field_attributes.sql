-- R1-00: per-type field attributes (defaults, ranges, display formats) live in
-- a single JSONB column on fields, mirroring the other field configuration
-- columns (formula/lookup/table/...). Absence (NULL) means legacy behavior.
ALTER TABLE "fields" ADD COLUMN "attributes" jsonb;
--> statement-breakpoint
GRANT UPDATE (attributes) ON fields TO suzubase_runtime;
