-- WhatsApp bulk campaign management ("Send" module). Additive only: new tables, no existing table or row is changed.
--
-- Tables:
--   whatsapp_campaign_templates   marketing template configuration + Meta approval state (seeded as PENDING_REVIEW, inactive)
--   whatsapp_campaigns            one row per uploaded list / send
--   whatsapp_campaign_recipients  one row per uploaded Excel row (valid, invalid, duplicate and suppressed rows are all kept)
--   whatsapp_message_events       append-only API + webhook lifecycle history (deduplicated by event_key)
--   whatsapp_campaign_exports     audit trail of report downloads
--   whatsapp_suppressions         central opt-out / do-not-message list
--
-- The seeded template row is NOT approved and NOT active. Campaigns cannot run until a Super Admin syncs the real
-- approval status from Meta (or records it manually, audited) and activates the template.
--
-- Rollback (destroys all campaign data; export reports first):
--   DROP TABLE IF EXISTS "whatsapp_campaign_exports";
--   DROP TABLE IF EXISTS "whatsapp_message_events";
--   DROP TABLE IF EXISTS "whatsapp_campaign_recipients";
--   DROP TABLE IF EXISTS "whatsapp_campaigns";
--   DROP TABLE IF EXISTS "whatsapp_campaign_templates";
--   DROP TABLE IF EXISTS "whatsapp_suppressions";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261207120000_whatsapp_campaigns';

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_templates" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "language" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'MARKETING',
  "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
  "status_source" TEXT NOT NULL DEFAULT 'CONFIG',
  "active" BOOLEAN NOT NULL DEFAULT false,
  "display_name" TEXT,
  "header_text" TEXT,
  "body_text" TEXT,
  "footer_text" TEXT,
  "cta_label" TEXT,
  "cta_url" TEXT,
  "body_variable_count" INTEGER NOT NULL DEFAULT 0,
  "variable_mapping" JSONB NOT NULL DEFAULT '[]',
  "components" JSONB,
  "meta_template_id" TEXT,
  "meta_rejected_reason" TEXT,
  "last_synced_at" TIMESTAMP(3),
  "activated_by" TEXT,
  "activated_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "whatsapp_campaign_templates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_campaign_templates_status_check"
    CHECK ("status" IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'UNKNOWN')),
  CONSTRAINT "whatsapp_campaign_templates_status_source_check"
    CHECK ("status_source" IN ('CONFIG', 'META', 'MANUAL')),
  CONSTRAINT "whatsapp_campaign_templates_category_check"
    CHECK ("category" IN ('MARKETING', 'UTILITY', 'AUTHENTICATION'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_templates_name_language_key"
  ON "whatsapp_campaign_templates" ("name", "language");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_templates_status_active_idx"
  ON "whatsapp_campaign_templates" ("status", "active");

CREATE TABLE IF NOT EXISTS "whatsapp_campaigns" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "template_id" TEXT,
  "template_name" TEXT,
  "template_language" TEXT,
  "created_by" TEXT NOT NULL,
  "created_by_label" TEXT,
  "create_idempotency_key" TEXT,
  "confirm_idempotency_key" TEXT,
  "source_file_name" TEXT NOT NULL,
  "source_file_size" INTEGER NOT NULL,
  "source_file_sha256" TEXT NOT NULL,
  "columns" JSONB NOT NULL DEFAULT '[]',
  "column_mapping" JSONB,
  "default_country" TEXT NOT NULL DEFAULT 'IN',
  "total_rows" INTEGER NOT NULL DEFAULT 0,
  "empty_rows" INTEGER NOT NULL DEFAULT 0,
  "consent_attested" BOOLEAN NOT NULL DEFAULT false,
  "consent_attested_at" TIMESTAMP(3),
  "unknown_number_policy" TEXT,
  "rate_per_second" INTEGER NOT NULL DEFAULT 10,
  "concurrency" INTEGER NOT NULL DEFAULT 5,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "worker_lease_until" TIMESTAMP(3),
  "paused_reason" TEXT,
  "last_error" TEXT,
  "confirmed_at" TIMESTAMP(3),
  "started_at" TIMESTAMP(3),
  "completed_at" TIMESTAMP(3),
  "cancelled_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "whatsapp_campaigns_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_campaigns_status_check"
    CHECK ("status" IN ('DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED', 'COMPLETED', 'CANCELLED')),
  CONSTRAINT "whatsapp_campaigns_template_id_fkey"
    FOREIGN KEY ("template_id") REFERENCES "whatsapp_campaign_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaigns_code_key" ON "whatsapp_campaigns" ("code");
-- NULL keys never collide, so only clients that send an Idempotency-Key are deduplicated.
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaigns_created_by_create_idempotency_key_key"
  ON "whatsapp_campaigns" ("created_by", "create_idempotency_key");
CREATE INDEX IF NOT EXISTS "whatsapp_campaigns_created_by_created_at_idx" ON "whatsapp_campaigns" ("created_by", "created_at");
CREATE INDEX IF NOT EXISTS "whatsapp_campaigns_status_updated_at_idx" ON "whatsapp_campaigns" ("status", "updated_at");
CREATE INDEX IF NOT EXISTS "whatsapp_campaigns_created_at_idx" ON "whatsapp_campaigns" ("created_at");

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_recipients" (
  "id" TEXT NOT NULL,
  "campaign_id" TEXT NOT NULL,
  "row_number" INTEGER NOT NULL,
  "candidate_name" TEXT,
  "email" TEXT,
  "raw_phone" TEXT,
  "phone_e164" TEXT,
  "raw_data" JSONB NOT NULL,
  "validation_status" TEXT NOT NULL DEFAULT 'PENDING',
  "validation_reason" TEXT,
  "validation_detail" TEXT,
  "consent_basis" TEXT,
  "candidate_id" TEXT,
  "template_params" JSONB,
  "submission_status" TEXT NOT NULL DEFAULT 'NOT_QUEUED',
  "delivery_status" TEXT NOT NULL DEFAULT 'NONE',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMP(3),
  "lease_expires_at" TIMESTAMP(3),
  "api_call_started_at" TIMESTAMP(3),
  "meta_message_id" TEXT,
  "provider_response" JSONB,
  "failure_code" TEXT,
  "failure_reason" TEXT,
  "queued_at" TIMESTAMP(3),
  "submitted_at" TIMESTAMP(3),
  "sent_at" TIMESTAMP(3),
  "delivered_at" TIMESTAMP(3),
  "read_at" TIMESTAMP(3),
  "failed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "whatsapp_campaign_recipients_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_campaign_recipients_validation_status_check"
    CHECK ("validation_status" IN ('PENDING', 'VALID', 'INVALID', 'DUPLICATE', 'SUPPRESSED')),
  CONSTRAINT "whatsapp_campaign_recipients_submission_status_check"
    CHECK ("submission_status" IN ('NOT_QUEUED', 'QUEUED', 'PROCESSING', 'SUBMITTED', 'FAILED', 'UNCERTAIN', 'SKIPPED')),
  CONSTRAINT "whatsapp_campaign_recipients_delivery_status_check"
    CHECK ("delivery_status" IN ('NONE', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
  CONSTRAINT "whatsapp_campaign_recipients_campaign_id_fkey"
    FOREIGN KEY ("campaign_id") REFERENCES "whatsapp_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_campaign_id_row_number_key"
  ON "whatsapp_campaign_recipients" ("campaign_id", "row_number");
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_meta_message_id_key"
  ON "whatsapp_campaign_recipients" ("meta_message_id");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_campaign_id_validation_status_idx"
  ON "whatsapp_campaign_recipients" ("campaign_id", "validation_status");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_queue_idx"
  ON "whatsapp_campaign_recipients" ("campaign_id", "submission_status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_campaign_id_delivery_status_idx"
  ON "whatsapp_campaign_recipients" ("campaign_id", "delivery_status");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_phone_e164_idx" ON "whatsapp_campaign_recipients" ("phone_e164");
-- Database-level duplicate guard: a number can be VALID only once per campaign, so a retry or a race can never
-- queue the same recipient twice. (Partial index: expressed in SQL only.)
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_one_valid_phone_per_campaign"
  ON "whatsapp_campaign_recipients" ("campaign_id", "phone_e164")
  WHERE "validation_status" = 'VALID';

CREATE TABLE IF NOT EXISTS "whatsapp_message_events" (
  "id" TEXT NOT NULL,
  "campaign_id" TEXT,
  "recipient_id" TEXT,
  "meta_message_id" TEXT,
  "source" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "event_timestamp" TIMESTAMP(3),
  "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "error_code" TEXT,
  "error_message" TEXT,
  "opaque_data" TEXT,
  "payload" JSONB,
  "event_key" TEXT NOT NULL,
  CONSTRAINT "whatsapp_message_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_message_events_source_check" CHECK ("source" IN ('WEBHOOK', 'API')),
  CONSTRAINT "whatsapp_message_events_campaign_id_fkey"
    FOREIGN KEY ("campaign_id") REFERENCES "whatsapp_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "whatsapp_message_events_recipient_id_fkey"
    FOREIGN KEY ("recipient_id") REFERENCES "whatsapp_campaign_recipients"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_message_events_event_key_key" ON "whatsapp_message_events" ("event_key");
CREATE INDEX IF NOT EXISTS "whatsapp_message_events_meta_message_id_idx" ON "whatsapp_message_events" ("meta_message_id");
CREATE INDEX IF NOT EXISTS "whatsapp_message_events_recipient_id_received_at_idx"
  ON "whatsapp_message_events" ("recipient_id", "received_at");
CREATE INDEX IF NOT EXISTS "whatsapp_message_events_campaign_id_received_at_idx"
  ON "whatsapp_message_events" ("campaign_id", "received_at");

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_exports" (
  "id" TEXT NOT NULL,
  "campaign_id" TEXT,
  "requested_by" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "filters" JSONB,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "row_count" INTEGER NOT NULL DEFAULT 0,
  "file_name" TEXT,
  "error" TEXT,
  "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMP(3),
  CONSTRAINT "whatsapp_campaign_exports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_campaign_exports_status_check" CHECK ("status" IN ('RUNNING', 'COMPLETED', 'FAILED')),
  CONSTRAINT "whatsapp_campaign_exports_campaign_id_fkey"
    FOREIGN KEY ("campaign_id") REFERENCES "whatsapp_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "whatsapp_campaign_exports_requested_by_started_at_idx"
  ON "whatsapp_campaign_exports" ("requested_by", "started_at");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_exports_campaign_id_idx" ON "whatsapp_campaign_exports" ("campaign_id");

CREATE TABLE IF NOT EXISTS "whatsapp_suppressions" (
  "id" TEXT NOT NULL,
  "phone_e164" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "note" TEXT,
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removed_at" TIMESTAMP(3),
  "removed_by" TEXT,
  CONSTRAINT "whatsapp_suppressions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_suppressions_reason_check" CHECK ("reason" IN ('OPT_OUT_KEYWORD', 'MANUAL')),
  CONSTRAINT "whatsapp_suppressions_source_check" CHECK ("source" IN ('WEBHOOK', 'ADMIN'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_suppressions_phone_e164_key" ON "whatsapp_suppressions" ("phone_e164");
CREATE INDEX IF NOT EXISTS "whatsapp_suppressions_removed_at_idx" ON "whatsapp_suppressions" ("removed_at");

-- The template submitted to Meta. Pending review and inactive: nothing here can be executed until Meta approves it.
-- body_text and the body variable mapping stay empty until they are synced from Meta (or entered by a Super Admin);
-- the submitted text is never re-typed or altered here.
INSERT INTO "whatsapp_campaign_templates"
  ("id", "name", "language", "category", "status", "status_source", "active", "display_name",
   "header_text", "footer_text", "cta_label", "cta_url", "updated_at")
SELECT gen_random_uuid()::text, 'careerbridge_multiple_opportunities', 'en', 'MARKETING', 'PENDING_REVIEW', 'CONFIG', false,
       'SRSB Career Bridge - Multiple Opportunities',
       '🚀 HIRING ALERT', 'Your Career. Your Opportunity. Your Bridge.', 'Apply Now', 'https://careerbridge.srsb.in',
       CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "whatsapp_campaign_templates"
  WHERE "name" = 'careerbridge_multiple_opportunities' AND "language" = 'en'
);
