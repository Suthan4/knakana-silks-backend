ALTER TABLE "website_leads"
  ALTER COLUMN "name" DROP NOT NULL,
  ALTER COLUMN "phone" DROP NOT NULL,
  ADD COLUMN "leadType" VARCHAR(40) NOT NULL DEFAULT 'GENERAL',
  ADD COLUMN "productId" BIGINT,
  ADD COLUMN "variantId" BIGINT,
  ADD COLUMN "productSlug" VARCHAR(180),
  ADD COLUMN "productName" VARCHAR(180),
  ADD COLUMN "cartSnapshot" JSONB;

CREATE INDEX "website_leads_leadType_createdAt_idx"
  ON "website_leads" ("leadType", "createdAt");
CREATE INDEX "website_leads_productId_variantId_idx"
  ON "website_leads" ("productId", "variantId");

CREATE TABLE "product_availability_subscriptions" (
  "id" BIGSERIAL PRIMARY KEY,
  "productId" BIGINT NOT NULL,
  "variantId" BIGINT,
  "productSlug" VARCHAR(180) NOT NULL,
  "productName" VARCHAR(180) NOT NULL,
  "email" VARCHAR(254) NOT NULL,
  "phone" VARCHAR(24),
  "consent" BOOLEAN NOT NULL DEFAULT TRUE,
  "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notifiedAt" TIMESTAMPTZ(6)
);
CREATE INDEX "product_availability_subscriptions_product_variant_status_idx"
  ON "product_availability_subscriptions" ("productId", "variantId", "status");
CREATE INDEX "product_availability_subscriptions_email_status_idx"
  ON "product_availability_subscriptions" ("email", "status");
CREATE UNIQUE INDEX "product_availability_subscriptions_active_email_unique"
  ON "product_availability_subscriptions"
  ("productId", COALESCE("variantId", 0), LOWER("email"))
  WHERE "status" = 'ACTIVE';

CREATE TABLE "abandoned_cart_reminders" (
  "id" BIGSERIAL PRIMARY KEY,
  "token" VARCHAR(36) NOT NULL UNIQUE,
  "email" VARCHAR(254) NOT NULL,
  "name" VARCHAR(80),
  "cartSnapshot" JSONB NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED',
  "scheduledFor" TIMESTAMPTZ(6) NOT NULL,
  "emailJobId" BIGINT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMPTZ(6)
);
CREATE INDEX "abandoned_cart_reminders_email_status_idx"
  ON "abandoned_cart_reminders" ("email", "status");
CREATE INDEX "abandoned_cart_reminders_status_scheduledFor_idx"
  ON "abandoned_cart_reminders" ("status", "scheduledFor");
