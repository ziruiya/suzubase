-- 0107: B2-E X-W7 SIEM integration -- the delivery layer for the T5
-- authoritative tenant audit trail (contract III). The audit body itself
-- (tenant_audit_events, same-transaction writes, UUID ids, keyset cursor)
-- is NOT rebuilt; this migration adds, on top of the existing outbox
-- mechanism's pattern (persistent queue, per-target delivery state,
-- exponential backoff, dead letters, manual replay):
--   1. siem_destinations        -- one export target per row (Splunk HEC /
--                                  Microsoft Sentinel Logs Ingestion /
--                                  generic HTTPS JSON), with filter and
--                                  redaction policy for the EXTERNAL copy
--                                  only (local audit is never filtered).
--   2. siem_destination_state   -- the per-destination fan-out scan cursor
--                                  (created_at, id) over tenant_audit_events.
--   3. siem_deliveries          -- per (destination, event) delivery state:
--                                  pending -> sending -> sent ->
--                                  acknowledged -> indexed, with
--                                  uncertain / dead / permanent_failure
--                                  side exits. Arrival guarantees are
--                                  layered per adapter; nothing here claims
--                                  exactly-once.
--   4. authentication.siem_pull_tokens (sba1_) -- the read-only Pull API
--      credential family (own prefix, own table, own definer verify
--      function, closed route mapping in SessionGuard), modelled on the
--      SCIM token family (0098). Only the sha256 lookup hash is stored.
CREATE TABLE "siem_destinations" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "endpoint_url" text NOT NULL,
  "config" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "secret_ciphertext" text,
  "filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "redaction" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "policy" text DEFAULT 'AUTO_RETRY_AT_LEAST_ONCE' NOT NULL,
  "rate_limit_per_minute" integer DEFAULT 300 NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "siem_destinations_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "siem_destinations_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id"),
  CONSTRAINT "siem_destinations_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "siem_destinations_kind_check" CHECK ("kind" IN ('splunk_hec', 'sentinel_logs', 'https_json')),
  CONSTRAINT "siem_destinations_policy_check" CHECK ("policy" IN ('AUTO_RETRY_AT_LEAST_ONCE', 'MANUAL_ON_UNCERTAIN')),
  CONSTRAINT "siem_destinations_name_check" CHECK (char_length("name") BETWEEN 1 AND 120),
  CONSTRAINT "siem_destinations_rate_check" CHECK ("rate_limit_per_minute" BETWEEN 1 AND 100000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "siem_destinations_name_uq" ON "siem_destinations" ("tenant_id", lower("name"));
--> statement-breakpoint
ALTER TABLE "siem_destinations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "siem_destinations" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "siem_destinations" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "siem_destination_state" (
  "tenant_id" uuid NOT NULL,
  "destination_id" uuid NOT NULL,
  "scan_created_at" timestamp with time zone NOT NULL,
  "scan_id" uuid NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "siem_destination_state_pkey" PRIMARY KEY ("tenant_id","destination_id"),
  CONSTRAINT "siem_destination_state_destination_fk" FOREIGN KEY ("tenant_id","destination_id") REFERENCES "public"."siem_destinations"("tenant_id","id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "siem_destination_state" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "siem_destination_state" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "siem_destination_state" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "siem_deliveries" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "destination_id" uuid NOT NULL,
  "event_id" uuid NOT NULL,
  "event_created_at" timestamp with time zone NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "claim_until" timestamp with time zone,
  "last_error" text,
  "last_http_status" integer,
  "ack_channel" text,
  "ack_id" text,
  "sent_at" timestamp with time zone,
  "acknowledged_at" timestamp with time zone,
  "indexed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "siem_deliveries_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "siem_deliveries_destination_fk" FOREIGN KEY ("tenant_id","destination_id") REFERENCES "public"."siem_destinations"("tenant_id","id") ON DELETE CASCADE,
  CONSTRAINT "siem_deliveries_event_unique" UNIQUE ("tenant_id","destination_id","event_id"),
  CONSTRAINT "siem_deliveries_status_check" CHECK ("status" IN ('pending', 'sending', 'sent', 'acknowledged', 'indexed', 'uncertain', 'dead', 'permanent_failure')),
  CONSTRAINT "siem_deliveries_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "siem_deliveries_due_idx" ON "siem_deliveries" ("tenant_id", "destination_id", "status", "next_attempt_at");
--> statement-breakpoint
CREATE INDEX "siem_deliveries_event_idx" ON "siem_deliveries" ("tenant_id", "event_id");
--> statement-breakpoint
ALTER TABLE "siem_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "siem_deliveries" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "siem_deliveries" TO suzubase_runtime;
--> statement-breakpoint
CREATE TABLE "authentication"."siem_pull_tokens" (
  "tenant_id" uuid NOT NULL,
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "issued_by" uuid NOT NULL,
  "label" text NOT NULL,
  "secret_hash" text NOT NULL,
  "expires_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "siem_pull_tokens_pkey" PRIMARY KEY ("tenant_id","id"),
  CONSTRAINT "siem_pull_tokens_secret_hash_unique" UNIQUE ("secret_hash"),
  CONSTRAINT "siem_pull_tokens_issuer_fk" FOREIGN KEY ("tenant_id","issued_by") REFERENCES "public"."tenant_members"("tenant_id","user_id"),
  CONSTRAINT "siem_pull_tokens_hash_check" CHECK ("secret_hash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "siem_pull_tokens_label_check" CHECK (char_length("label") BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "authentication"."siem_pull_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_scope ON "authentication"."siem_pull_tokens" TO suzubase_runtime
  USING ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = nullif(current_setting('suzubase.tenant_id', true), '')::uuid);
--> statement-breakpoint
GRANT SELECT ("tenant_id","id","issued_by","label","expires_at","last_used_at","created_at","revoked_at"),
  INSERT, UPDATE ("revoked_at") ON "authentication"."siem_pull_tokens" TO suzubase_runtime;
--> statement-breakpoint
-- Verification: a live token (unrevoked, unexpired) issued by an active
-- human tenant administrator. Current DB state on every request (no cached
-- conclusion); last_used_at is stamped here (definer), so the runtime role
-- never needs UPDATE on it. The token's only power is the SIEM Pull read;
-- route mapping in SessionGuard is closed (@SiemPullEndpoint handlers only).
CREATE FUNCTION authentication.verify_siem_token(lookup_hash text)
RETURNS TABLE (tenant_id uuid, user_id uuid, id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE authentication.siem_pull_tokens t SET last_used_at = clock_timestamp()
  FROM public.tenant_members m, public.users u
  WHERE t.secret_hash = lookup_hash AND t.revoked_at IS NULL
    AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
    AND m.tenant_id = t.tenant_id AND m.user_id = t.issued_by
    AND m.disabled_at IS NULL AND m.is_admin AND m.member_kind = 'member'
    AND u.tenant_id = t.tenant_id AND u.id = t.issued_by AND u.principal_type <> 'system'
  RETURNING t.tenant_id, t.issued_by, t.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION authentication.verify_siem_token(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION authentication.verify_siem_token(text) TO suzubase_runtime;
