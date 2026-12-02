-- CreateTable
CREATE TABLE "AdminBotContact" (
    "telegramId" BIGINT NOT NULL,
    "username" TEXT,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AdminBotContact_pkey" PRIMARY KEY ("telegramId")
);

-- CreateIndex
CREATE INDEX "AdminBotContact_username_lastSeenAt_idx" ON "AdminBotContact"("username", "lastSeenAt");
