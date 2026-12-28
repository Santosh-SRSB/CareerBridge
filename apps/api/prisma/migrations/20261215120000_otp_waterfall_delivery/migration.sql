-- OTP waterfall: delivery attempts + application-level SMTP daily counter (IST).
-- Does not measure emails sent outside CareerBridge.
-- Additive only. No automatic down/rollback migration is shipped.
-- Safe rollback (manual, after approval): drop new tables/columns/types after disabling the feature flag.
-- Drift policy: existing objects are accepted only when their definitions match exactly; otherwise RAISE.

-- ---------------------------------------------------------------------------
-- Enums (create or verify labels + order)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  actual text[];
  expected text[] := ARRAY['EMAIL', 'WHATSAPP', 'FIREBASE'];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OtpDeliveryChannel') THEN
    SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
      INTO actual
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typname = 'OtpDeliveryChannel';
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION
        'OtpDeliveryChannel exists with unexpected labels (have %, want %)',
        actual, expected;
    END IF;
  ELSE
    CREATE TYPE "OtpDeliveryChannel" AS ENUM ('EMAIL', 'WHATSAPP', 'FIREBASE');
  END IF;
END $$;

DO $$
DECLARE
  actual text[];
  expected text[] := ARRAY[
    'RESERVED', 'SENT', 'FAILED', 'TIMED_OUT', 'SKIPPED', 'PENDING', 'UNKNOWN'
  ];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OtpDeliveryAttemptStatus') THEN
    SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
      INTO actual
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typname = 'OtpDeliveryAttemptStatus';
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION
        'OtpDeliveryAttemptStatus exists with unexpected labels (have %, want %)',
        actual, expected;
    END IF;
  ELSE
    CREATE TYPE "OtpDeliveryAttemptStatus" AS ENUM (
      'RESERVED',
      'SENT',
      'FAILED',
      'TIMED_OUT',
      'SKIPPED',
      'PENDING',
      'UNKNOWN'
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- otp_requests additive columns (add or verify)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  col_udt text;
  col_null text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'otp_requests'
      AND column_name = 'active_delivery_channel'
  ) THEN
    SELECT udt_name, is_nullable
      INTO col_udt, col_null
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'otp_requests'
      AND column_name = 'active_delivery_channel';
    IF col_udt IS DISTINCT FROM 'OtpDeliveryChannel' OR col_null IS DISTINCT FROM 'YES' THEN
      RAISE EXCEPTION
        'otp_requests.active_delivery_channel incompatible (udt=%, nullable=%)',
        col_udt, col_null;
    END IF;
  ELSE
    ALTER TABLE "otp_requests"
      ADD COLUMN "active_delivery_channel" "OtpDeliveryChannel";
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'otp_requests'
      AND column_name = 'delivery_status'
  ) THEN
    SELECT udt_name, is_nullable
      INTO col_udt, col_null
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'otp_requests'
      AND column_name = 'delivery_status';
    IF col_udt IS DISTINCT FROM 'text' OR col_null IS DISTINCT FROM 'YES' THEN
      RAISE EXCEPTION
        'otp_requests.delivery_status incompatible (udt=%, nullable=%)',
        col_udt, col_null;
    END IF;
  ELSE
    ALTER TABLE "otp_requests"
      ADD COLUMN "delivery_status" TEXT;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- otp_email_daily_counters (create or verify)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  col record;
  pk_cols text[];
BEGIN
  IF to_regclass('public.otp_email_daily_counters') IS NOT NULL THEN
    FOR col IN
      SELECT column_name, udt_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'otp_email_daily_counters'
    LOOP
      IF col.column_name = 'day_ist' THEN
        IF col.udt_name IS DISTINCT FROM 'timestamp'
           OR col.is_nullable IS DISTINCT FROM 'NO' THEN
          RAISE EXCEPTION 'otp_email_daily_counters.day_ist incompatible';
        END IF;
      ELSIF col.column_name = 'reserved_count' THEN
        IF col.udt_name IS DISTINCT FROM 'int4'
           OR col.is_nullable IS DISTINCT FROM 'NO'
           OR COALESCE(col.column_default, '') NOT LIKE '%0%' THEN
          RAISE EXCEPTION 'otp_email_daily_counters.reserved_count incompatible';
        END IF;
      ELSIF col.column_name = 'confirmed_count' THEN
        IF col.udt_name IS DISTINCT FROM 'int4'
           OR col.is_nullable IS DISTINCT FROM 'NO'
           OR COALESCE(col.column_default, '') NOT LIKE '%0%' THEN
          RAISE EXCEPTION 'otp_email_daily_counters.confirmed_count incompatible';
        END IF;
      ELSIF col.column_name = 'updated_at' THEN
        IF col.udt_name IS DISTINCT FROM 'timestamp'
           OR col.is_nullable IS DISTINCT FROM 'NO' THEN
          RAISE EXCEPTION 'otp_email_daily_counters.updated_at incompatible';
        END IF;
      ELSE
        RAISE EXCEPTION 'otp_email_daily_counters has unexpected column %', col.column_name;
      END IF;
    END LOOP;

    IF (
      SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'otp_email_daily_counters'
    ) IS DISTINCT FROM 4 THEN
      RAISE EXCEPTION 'otp_email_daily_counters column count mismatch';
    END IF;

    SELECT array_agg(a.attname::text ORDER BY k.n)
      INTO pk_cols
    FROM pg_index i
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = 'public.otp_email_daily_counters'::regclass
      AND i.indisprimary;
    IF pk_cols IS DISTINCT FROM ARRAY['day_ist']::text[] THEN
      RAISE EXCEPTION 'otp_email_daily_counters primary key mismatch (have %)', pk_cols;
    END IF;
  ELSE
    CREATE TABLE "otp_email_daily_counters" (
      "day_ist" TIMESTAMP(3) NOT NULL,
      "reserved_count" INTEGER NOT NULL DEFAULT 0,
      "confirmed_count" INTEGER NOT NULL DEFAULT 0,
      "updated_at" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "otp_email_daily_counters_pkey" PRIMARY KEY ("day_ist")
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- otp_delivery_attempts (create or verify)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  col record;
  pk_cols text[];
  expected_cols text[] := ARRAY[
    'id', 'otp_request_id', 'channel', 'attempt_no', 'status',
    'provider_message_id', 'error_code', 'idempotency_key', 'created_at'
  ];
  actual_cols text[];
BEGIN
  IF to_regclass('public.otp_delivery_attempts') IS NOT NULL THEN
    SELECT array_agg(column_name::text ORDER BY ordinal_position)
      INTO actual_cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'otp_delivery_attempts';
    IF actual_cols IS DISTINCT FROM expected_cols THEN
      RAISE EXCEPTION
        'otp_delivery_attempts columns mismatch (have %, want %)',
        actual_cols, expected_cols;
    END IF;

    FOR col IN
      SELECT column_name, udt_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'otp_delivery_attempts'
    LOOP
      IF col.column_name = 'id' THEN
        IF col.udt_name <> 'text' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.id incompatible';
        END IF;
      ELSIF col.column_name = 'otp_request_id' THEN
        IF col.udt_name <> 'text' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.otp_request_id incompatible';
        END IF;
      ELSIF col.column_name = 'channel' THEN
        IF col.udt_name <> 'OtpDeliveryChannel' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.channel incompatible';
        END IF;
      ELSIF col.column_name = 'attempt_no' THEN
        IF col.udt_name <> 'int4' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.attempt_no incompatible';
        END IF;
      ELSIF col.column_name = 'status' THEN
        IF col.udt_name <> 'OtpDeliveryAttemptStatus' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.status incompatible';
        END IF;
      ELSIF col.column_name = 'provider_message_id' THEN
        IF col.udt_name <> 'text' OR col.is_nullable <> 'YES' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.provider_message_id incompatible';
        END IF;
      ELSIF col.column_name = 'error_code' THEN
        IF col.udt_name <> 'text' OR col.is_nullable <> 'YES' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.error_code incompatible';
        END IF;
      ELSIF col.column_name = 'idempotency_key' THEN
        IF col.udt_name <> 'text' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.idempotency_key incompatible';
        END IF;
      ELSIF col.column_name = 'created_at' THEN
        IF col.udt_name <> 'timestamp' OR col.is_nullable <> 'NO' THEN
          RAISE EXCEPTION 'otp_delivery_attempts.created_at incompatible';
        END IF;
      END IF;
    END LOOP;

    SELECT array_agg(a.attname::text ORDER BY k.n)
      INTO pk_cols
    FROM pg_index i
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = 'public.otp_delivery_attempts'::regclass
      AND i.indisprimary;
    IF pk_cols IS DISTINCT FROM ARRAY['id']::text[] THEN
      RAISE EXCEPTION 'otp_delivery_attempts primary key mismatch (have %)', pk_cols;
    END IF;
  ELSE
    CREATE TABLE "otp_delivery_attempts" (
      "id" TEXT NOT NULL,
      "otp_request_id" TEXT NOT NULL,
      "channel" "OtpDeliveryChannel" NOT NULL,
      "attempt_no" INTEGER NOT NULL,
      "status" "OtpDeliveryAttemptStatus" NOT NULL,
      "provider_message_id" TEXT,
      "error_code" TEXT,
      "idempotency_key" TEXT NOT NULL,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "otp_delivery_attempts_pkey" PRIMARY KEY ("id")
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Indexes (create or verify uniqueness + columns)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  idx_cols text[];
  is_unique boolean;
BEGIN
  -- idempotency unique
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'otp_delivery_attempts_idempotency_key_key') THEN
    SELECT i.indisunique,
           array_agg(a.attname::text ORDER BY k.n)
      INTO is_unique, idx_cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE c.relname = 'otp_delivery_attempts_idempotency_key_key'
    GROUP BY i.indisunique;
    IF NOT is_unique OR idx_cols IS DISTINCT FROM ARRAY['idempotency_key']::text[] THEN
      RAISE EXCEPTION
        'index otp_delivery_attempts_idempotency_key_key incompatible (unique=%, cols=%)',
        is_unique, idx_cols;
    END IF;
  ELSE
    CREATE UNIQUE INDEX "otp_delivery_attempts_idempotency_key_key"
      ON "otp_delivery_attempts"("idempotency_key");
  END IF;

  -- (otp_request_id, channel, attempt_no) unique
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE relname = 'otp_delivery_attempts_otp_request_id_channel_attempt_no_key'
  ) THEN
    SELECT i.indisunique,
           array_agg(a.attname::text ORDER BY k.n)
      INTO is_unique, idx_cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE c.relname = 'otp_delivery_attempts_otp_request_id_channel_attempt_no_key'
    GROUP BY i.indisunique;
    IF NOT is_unique
       OR idx_cols IS DISTINCT FROM ARRAY['otp_request_id', 'channel', 'attempt_no']::text[] THEN
      RAISE EXCEPTION
        'index otp_delivery_attempts_otp_request_id_channel_attempt_no_key incompatible (unique=%, cols=%)',
        is_unique, idx_cols;
    END IF;
  ELSE
    CREATE UNIQUE INDEX "otp_delivery_attempts_otp_request_id_channel_attempt_no_key"
      ON "otp_delivery_attempts"("otp_request_id", "channel", "attempt_no");
  END IF;

  -- otp_request_id btree
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'otp_delivery_attempts_otp_request_id_idx') THEN
    SELECT i.indisunique,
           array_agg(a.attname::text ORDER BY k.n)
      INTO is_unique, idx_cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE c.relname = 'otp_delivery_attempts_otp_request_id_idx'
    GROUP BY i.indisunique;
    IF is_unique OR idx_cols IS DISTINCT FROM ARRAY['otp_request_id']::text[] THEN
      RAISE EXCEPTION
        'index otp_delivery_attempts_otp_request_id_idx incompatible (unique=%, cols=%)',
        is_unique, idx_cols;
    END IF;
  ELSE
    CREATE INDEX "otp_delivery_attempts_otp_request_id_idx"
      ON "otp_delivery_attempts"("otp_request_id");
  END IF;

  -- provider_message_id btree
  IF EXISTS (
    SELECT 1 FROM pg_class WHERE relname = 'otp_delivery_attempts_provider_message_id_idx'
  ) THEN
    SELECT i.indisunique,
           array_agg(a.attname::text ORDER BY k.n)
      INTO is_unique, idx_cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE c.relname = 'otp_delivery_attempts_provider_message_id_idx'
    GROUP BY i.indisunique;
    IF is_unique OR idx_cols IS DISTINCT FROM ARRAY['provider_message_id']::text[] THEN
      RAISE EXCEPTION
        'index otp_delivery_attempts_provider_message_id_idx incompatible (unique=%, cols=%)',
        is_unique, idx_cols;
    END IF;
  ELSE
    CREATE INDEX "otp_delivery_attempts_provider_message_id_idx"
      ON "otp_delivery_attempts"("provider_message_id");
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Foreign key (create or verify)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  def text;
  expected text :=
    'FOREIGN KEY (otp_request_id) REFERENCES otp_requests(id) ON UPDATE CASCADE ON DELETE CASCADE';
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'otp_delivery_attempts_otp_request_id_fkey'
  ) THEN
    SELECT pg_get_constraintdef(oid) INTO def
    FROM pg_constraint
    WHERE conname = 'otp_delivery_attempts_otp_request_id_fkey';
    IF def IS DISTINCT FROM expected THEN
      RAISE EXCEPTION
        'otp_delivery_attempts_otp_request_id_fkey incompatible (have %, want %)',
        def, expected;
    END IF;
    -- Also verify attaching table
    IF (
      SELECT conrelid::regclass::text
      FROM pg_constraint
      WHERE conname = 'otp_delivery_attempts_otp_request_id_fkey'
    ) IS DISTINCT FROM 'otp_delivery_attempts' THEN
      RAISE EXCEPTION 'otp_delivery_attempts_otp_request_id_fkey attached to wrong table';
    END IF;
  ELSE
    ALTER TABLE "otp_delivery_attempts"
      ADD CONSTRAINT "otp_delivery_attempts_otp_request_id_fkey"
      FOREIGN KEY ("otp_request_id") REFERENCES "otp_requests"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
