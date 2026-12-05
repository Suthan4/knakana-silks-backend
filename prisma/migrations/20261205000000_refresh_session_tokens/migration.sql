CREATE TABLE "refresh_session_tokens" (
  "id" BIGSERIAL NOT NULL,
  "userId" BIGINT NOT NULL,
  "familyId" TEXT NOT NULL,
  "tokenHash" CHAR(64) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revoked" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userAgent" TEXT,
  "ip" TEXT,
  CONSTRAINT "refresh_session_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "refresh_session_tokens_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "refresh_session_tokens_tokenHash_key"
  ON "refresh_session_tokens"("tokenHash");
CREATE INDEX "refresh_session_tokens_userId_idx"
  ON "refresh_session_tokens"("userId");
CREATE INDEX "refresh_session_tokens_familyId_idx"
  ON "refresh_session_tokens"("familyId");
CREATE INDEX "refresh_session_tokens_expiresAt_idx"
  ON "refresh_session_tokens"("expiresAt");
