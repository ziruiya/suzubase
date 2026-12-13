-- J4 X-O1 mail sharing, core tables (brief
-- J4-CONSTRUCTION-BRIEF-20261213 section 3, migration 1 of 3). The
-- shared-inbox surface over mailboxes the tenant already owns
-- elsewhere: mail applications (containers) and their accounts, system
-- + custom folders, threads, messages, mail-domain file records and
-- item definitions. Mailbox hosting is NOT here (SuzuMail's domain,
-- zero sync / zero interface -- docs/mail-sharing.md).
CREATE TABLE "mail_applications" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "sort" integer DEFAULT 0 NOT NULL,
  "custom_statuses" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "html_allowed" boolean DEFAULT true NOT NULL,
  "attachments_allowed" boolean DEFAULT true NOT NULL,
  "keep_attachments" boolean DEFAULT true NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_applications_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_applications_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE "mail_applications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_applications" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_applications" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "mail_accounts" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "address" text NOT NULL,
  "display_name" text DEFAULT '' NOT NULL,
  "imap_host" text NOT NULL,
  "imap_port" integer NOT NULL,
  "imap_encryption" text DEFAULT 'ssl' NOT NULL,
  "imap_auth_user" text NOT NULL,
  "smtp_host" text NOT NULL,
  "smtp_port" integer NOT NULL,
  "smtp_encryption" text DEFAULT 'starttls' NOT NULL,
  "smtp_auth_user" text NOT NULL,
  "imap_credential_cipher" text NOT NULL,
  "smtp_credential_cipher" text,
  "last_uid" bigint DEFAULT 0 NOT NULL,
  "uid_validity" text,
  "last_pull_at" timestamp with time zone,
  "last_pull_status" text,
  "fail_streak" integer DEFAULT 0 NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_accounts_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_accounts_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_accounts_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_accounts_imap_encryption_check" CHECK ("imap_encryption" IN ('ssl','starttls','plain')),
  CONSTRAINT "mail_accounts_smtp_encryption_check" CHECK ("smtp_encryption" IN ('ssl','starttls','plain')),
  CONSTRAINT "mail_accounts_pull_status_check" CHECK ("last_pull_status" IS NULL OR "last_pull_status" IN ('ok','auth','connection','tls','other'))
);
--> statement-breakpoint
ALTER TABLE "mail_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_accounts" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_accounts" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_accounts_application_idx" ON "mail_accounts" ("tenant_id","application_id");
--> statement-breakpoint
CREATE TABLE "mail_folders" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "system_key" text,
  "name" text NOT NULL,
  "sort" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_folders_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_folders_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_folders_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_folders_kind_check" CHECK ("kind" IN ('system','custom')),
  CONSTRAINT "mail_folders_system_key_check" CHECK ("system_key" IS NULL OR "system_key" IN ('inbox','sent','drafts','trash')),
  CONSTRAINT "mail_folders_system_unique" UNIQUE ("tenant_id","application_id","system_key")
);
--> statement-breakpoint
ALTER TABLE "mail_folders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_folders" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_folders" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_folders_application_idx" ON "mail_folders" ("tenant_id","application_id","sort");
--> statement-breakpoint
CREATE TABLE "mail_threads" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "account_id" uuid NOT NULL,
  "folder_id" uuid NOT NULL,
  "subject" text DEFAULT '' NOT NULL,
  "subject_normalized" text DEFAULT '' NOT NULL,
  "status" text DEFAULT 'unprocessed' NOT NULL,
  "assignee_user_id" uuid,
  "confirmer_user_id" uuid,
  "urgency" integer DEFAULT 2 NOT NULL,
  "warning_at" timestamp with time zone,
  "memo" text DEFAULT '' NOT NULL,
  "item_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "first_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_at" timestamp with time zone DEFAULT now() NOT NULL,
  "message_count" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_threads_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_threads_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_threads_account_fk" FOREIGN KEY ("tenant_id","account_id") REFERENCES "public"."mail_accounts"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_threads_folder_fk" FOREIGN KEY ("tenant_id","folder_id") REFERENCES "public"."mail_folders"("tenant_id","id"),
  CONSTRAINT "mail_threads_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_threads_urgency_check" CHECK ("urgency" IN (1, 2, 3))
);
--> statement-breakpoint
ALTER TABLE "mail_threads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_threads" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_threads" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_threads_list_idx" ON "mail_threads" ("tenant_id","application_id","folder_id","last_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE INDEX "mail_threads_status_idx" ON "mail_threads" ("tenant_id","application_id","status");
--> statement-breakpoint
CREATE TABLE "mail_messages" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "thread_id" uuid NOT NULL,
  "account_id" uuid NOT NULL,
  "direction" text NOT NULL,
  "uid" bigint,
  "message_id" text,
  "in_reply_to" text,
  "references" text,
  "from_addr" jsonb NOT NULL,
  "to_addrs" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "cc_addrs" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "subject" text DEFAULT '' NOT NULL,
  "body_text" text DEFAULT '' NOT NULL,
  "body_html" text,
  "raw_ref" text,
  "sent_at" timestamp with time zone,
  "received_at" timestamp with time zone,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_messages_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_messages_thread_fk" FOREIGN KEY ("tenant_id","thread_id") REFERENCES "public"."mail_threads"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_messages_account_fk" FOREIGN KEY ("tenant_id","account_id") REFERENCES "public"."mail_accounts"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_messages_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_messages_direction_check" CHECK ("direction" IN ('in','out','draft'))
);
--> statement-breakpoint
ALTER TABLE "mail_messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_messages" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_messages" TO suzubase_runtime;
--> statement-breakpoint
CREATE UNIQUE INDEX "mail_messages_account_uid_unique" ON "mail_messages" ("tenant_id","account_id","uid") WHERE "uid" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "mail_messages_thread_idx" ON "mail_messages" ("tenant_id","thread_id","created_at");
--> statement-breakpoint
CREATE INDEX "mail_messages_message_id_idx" ON "mail_messages" ("tenant_id","message_id");
--> statement-breakpoint
CREATE TABLE "mail_message_files" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "message_id" uuid NOT NULL,
  "name" text NOT NULL,
  "content_type" text NOT NULL,
  "bytes" integer NOT NULL,
  "sha256" text,
  "state" text DEFAULT 'READY' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "mail_message_files_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_message_files_message_fk" FOREIGN KEY ("tenant_id","message_id") REFERENCES "public"."mail_messages"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_message_files_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_message_files_state_check" CHECK ("state" IN ('READY','DELETED'))
);
--> statement-breakpoint
ALTER TABLE "mail_message_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_message_files" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_message_files" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_message_files_message_idx" ON "mail_message_files" ("tenant_id","message_id");
--> statement-breakpoint
CREATE TABLE "mail_item_defs" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "application_id" uuid NOT NULL,
  "name" text NOT NULL,
  "type" text NOT NULL,
  "options" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "sort" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mail_item_defs_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "mail_item_defs_application_fk" FOREIGN KEY ("tenant_id","application_id") REFERENCES "public"."mail_applications"("tenant_id","id") ON DELETE cascade,
  CONSTRAINT "mail_item_defs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade,
  CONSTRAINT "mail_item_defs_type_check" CHECK ("type" IN ('text','choice','member'))
);
--> statement-breakpoint
ALTER TABLE "mail_item_defs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "mail_item_defs" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_item_defs" TO suzubase_runtime;
--> statement-breakpoint
CREATE INDEX "mail_item_defs_application_idx" ON "mail_item_defs" ("tenant_id","application_id","sort");
