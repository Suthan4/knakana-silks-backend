/*
  Warnings:

  - You are about to drop the `refresh_session_tokens` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "refresh_session_tokens" DROP CONSTRAINT "refresh_session_tokens_userId_fkey";

-- DropTable
DROP TABLE "refresh_session_tokens";
