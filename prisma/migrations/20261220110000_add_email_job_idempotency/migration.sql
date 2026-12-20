-- Add an optional idempotency key so webhook retries and duplicate business
-- events cannot enqueue the same logical notification more than once.
ALTER TABLE "email_jobs"
  ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "email_jobs_idempotency_key_key"
  ON "email_jobs" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
