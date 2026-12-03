ALTER TABLE workflow_states ADD COLUMN instructions text,
  ADD CONSTRAINT workflow_states_instructions_length CHECK (char_length(instructions) <= 2000);
--> statement-breakpoint
ALTER TABLE workflow_actions ADD COLUMN instructions text,
  ADD CONSTRAINT workflow_actions_instructions_length CHECK (char_length(instructions) <= 2000);
--> statement-breakpoint
ALTER TABLE record_comments ADD COLUMN parent_id uuid, ADD COLUMN formatted_spans jsonb;
--> statement-breakpoint
ALTER TABLE record_comments ADD CONSTRAINT record_comments_parent_fk
  FOREIGN KEY (tenant_id, app_id, record_id, parent_id)
  REFERENCES record_comments (tenant_id, app_id, record_id, id);
--> statement-breakpoint
CREATE INDEX record_comments_parent_idx ON record_comments (tenant_id, app_id, record_id, parent_id);
