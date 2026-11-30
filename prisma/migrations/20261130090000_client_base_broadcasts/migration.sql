-- Stage 6C (D-058): customer profile + marketing consent, Telegram groups and members, broadcasts.
-- Additive only: no existing column or row is changed or removed.

-- CreateEnum
CREATE TYPE "CustomerSource" AS ENUM ('BOT', 'MINI_APP', 'GROUP');

-- CreateEnum
CREATE TYPE "BroadcastSegment" AS ENUM ('SUBSCRIBERS', 'SUBSCRIBERS_WITH_BOOKINGS', 'SUBSCRIBERS_FROM_GROUP');

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "anonymizedAt" TIMESTAMPTZ(3),
ADD COLUMN     "marketingConsent" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "marketingConsentAt" TIMESTAMPTZ(3),
ADD COLUMN     "phoneVerified" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "profileCompletedAt" TIMESTAMPTZ(3),
ADD COLUMN     "profileFirstName" TEXT,
ADD COLUMN     "profileLastName" TEXT,
ADD COLUMN     "source" "CustomerSource" NOT NULL DEFAULT 'BOT';

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "broadcastId" UUID;

-- CreateTable
CREATE TABLE "TelegramGroup" (
    "chatId" BIGINT NOT NULL,
    "title" TEXT,
    "botStatus" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TelegramGroup_pkey" PRIMARY KEY ("chatId")
);

-- CreateTable
CREATE TABLE "GroupMember" (
    "chatId" BIGINT NOT NULL,
    "customerId" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "joinedAt" TIMESTAMPTZ(3),
    "leftAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "GroupMember_pkey" PRIMARY KEY ("chatId","customerId")
);

-- CreateTable
CREATE TABLE "Broadcast" (
    "id" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdById" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "withCatalogButton" BOOLEAN NOT NULL DEFAULT true,
    "segment" "BroadcastSegment" NOT NULL,
    "recipients" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Broadcast_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupMember_customerId_idx" ON "GroupMember"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Broadcast_idempotencyKey_key" ON "Broadcast"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Notification_broadcastId_status_idx" ON "Notification"("broadcastId", "status");

-- AddForeignKey
ALTER TABLE "GroupMember" ADD CONSTRAINT "GroupMember_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "TelegramGroup"("chatId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMember" ADD CONSTRAINT "GroupMember_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Broadcast" ADD CONSTRAINT "Broadcast_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "StaffUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "Broadcast"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Broadcasts are history: no UPDATE / DELETE (same rule as the ledger and audit log).
CREATE TRIGGER "Broadcast_append_only" BEFORE UPDATE OR DELETE ON "Broadcast"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
