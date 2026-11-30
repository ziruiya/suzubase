-- R5 gate 2 (R5-05): attachment body extraction pipeline. One row per file
-- content version (files.sha256): the extraction outcome and the normalized
-- text that the search indexer projects into search_documents with
-- source_kind='attachment'. There is deliberately no FK to files: file rows
-- are physically purged by file maintenance, and orphan extraction rows are
-- reaped by the extraction service. Visibility is never derived from this
-- table alone -- queries re-check the file, its references and the version.
CREATE TABLE "file_extractions" (
	"tenant_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"reason_code" text,
	"text_normalized" text,
	"extracted_chars" integer DEFAULT 0 NOT NULL,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_extractions_pk" PRIMARY KEY("tenant_id","file_id"),
	CONSTRAINT "file_extractions_status_check" CHECK ("status" IN ('processing','done','failed','unsupported')),
	CONSTRAINT "file_extractions_chars_check" CHECK ("extracted_chars" >= 0)
);
--> statement-breakpoint
ALTER TABLE "file_extractions" ADD CONSTRAINT "file_extractions_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "file_extractions_tenant_status_idx" ON "file_extractions" ("tenant_id","status");
--> statement-breakpoint
ALTER TABLE file_extractions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON file_extractions TO suzubase_runtime
  USING (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON file_extractions TO suzubase_runtime;
