CREATE TABLE "website_leads" (
  "id" BIGSERIAL PRIMARY KEY,
  "name" VARCHAR(80) NOT NULL,
  "phone" VARCHAR(24) NOT NULL,
  "email" VARCHAR(254),
  "interest" VARCHAR(80) NOT NULL DEFAULT 'Personal saree assistance',
  "message" VARCHAR(1000),
  "source" VARCHAR(80) NOT NULL DEFAULT 'website',
  "pageUrl" VARCHAR(500),
  "consent" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "website_leads_createdAt_idx" ON "website_leads" ("createdAt");
CREATE INDEX "website_leads_phone_idx" ON "website_leads" ("phone");