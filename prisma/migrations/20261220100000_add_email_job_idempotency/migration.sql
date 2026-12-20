-- Prevent duplicate enqueueing when payment/shipping webhooks are retried.
ALTER TABLE "email_jobs"
  ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "email_jobs_idempotency_key_key"
  ON "email_jobs" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
