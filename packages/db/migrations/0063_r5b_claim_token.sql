-- R5-05 rework (GPT P1-01): every extraction claim carries a generation
-- token. commitOutcome writes only for the row's current token holder,
-- so a stale-reclaimed worker's late result is discarded atomically.
ALTER TABLE file_extractions ADD COLUMN claim_token uuid;
