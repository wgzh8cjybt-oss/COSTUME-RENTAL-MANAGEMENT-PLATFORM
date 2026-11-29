-- CreateEnum
CREATE TYPE "SupportDirection" AS ENUM ('IN', 'OUT');

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "botBlockedAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "lockedAt" TIMESTAMPTZ(3),
ADD COLUMN     "nextAttemptAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "SupportMessage" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "direction" "SupportDirection" NOT NULL,
    "text" TEXT NOT NULL,
    "telegramMessageId" BIGINT,
    "staffUserId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupportMessage_customerId_createdAt_idx" ON "SupportMessage"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_channel_status_nextAttemptAt_idx" ON "Notification"("channel", "status", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "SupportMessage" ADD CONSTRAINT "SupportMessage_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Support conversation history is append-only (like the ledger and audit log).
CREATE TRIGGER "SupportMessage_append_only" BEFORE UPDATE OR DELETE ON "SupportMessage"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
