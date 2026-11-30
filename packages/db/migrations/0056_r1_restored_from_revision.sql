-- R1-07 (GPT P0-01): a restored history event records which revision it restored to.
ALTER TABLE "record_events" ADD COLUMN "restored_from_revision" integer;
