-- Add an optional idempotency key so repeated business events do not enqueue
-- duplicate logical notifications. PostgreSQL permits multiple NULL values in
-- a regular unique index, so legacy jobs remain compatible.
ALTER TABLE "email_jobs"
  ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT,
  ADD COLUMN IF NOT EXISTS "text" TEXT,
  ADD COLUMN IF NOT EXISTS "attachments" JSONB;

CREATE UNIQUE INDEX IF NOT EXISTS "email_jobs_idempotency_key_key"
  ON "email_jobs" ("idempotency_key");
