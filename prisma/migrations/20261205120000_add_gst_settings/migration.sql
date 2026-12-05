CREATE TABLE "gst_settings" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "gstEnabled" BOOLEAN NOT NULL DEFAULT false,
  "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 5.00,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "gst_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gst_settings_singleton_check" CHECK ("id" = 1),
  CONSTRAINT "gst_settings_rate_check" CHECK ("gstRate" >= 0 AND "gstRate" <= 100)
);

INSERT INTO "gst_settings" ("id", "gstEnabled", "gstRate", "updatedAt")
VALUES (1, false, 5.00, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
