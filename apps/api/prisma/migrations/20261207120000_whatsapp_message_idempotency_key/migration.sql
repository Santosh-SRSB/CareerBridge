-- Database-enforced idempotency for outbound WhatsApp messages.
--
-- ADDITIVE and backward compatible: one nullable column and one unique index. Code that does not
-- know the column (the previously deployed API revision, and a rollback to it) keeps working: it
-- never reads or writes it, and a NULL key never conflicts with anything.
--
-- Rollback (only if ever needed; the column is harmless to leave in place):
--   DROP INDEX IF EXISTS "whatsapp_messages_idempotency_key_key";
--   ALTER TABLE "whatsapp_messages" DROP COLUMN IF EXISTS "idempotency_key";
--
-- Locking: ADD COLUMN without a default is a catalog-only change; the unique index is built over a
-- column that is NULL in every existing row. whatsapp_messages is small (message log), so the brief
-- table lock taken by CREATE UNIQUE INDEX is negligible.

ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_messages_idempotency_key_key"
  ON "whatsapp_messages"("idempotency_key");
