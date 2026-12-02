-- AlterTable
ALTER TABLE "StaffUser" ADD COLUMN     "homeAddress" TEXT,
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "phone" TEXT,
ADD COLUMN     "position" TEXT,
ADD COLUMN     "registrationAddress" TEXT,
ADD COLUMN     "telegramUsername" TEXT,
ADD COLUMN     "welcomeSentAt" TIMESTAMPTZ(3);

-- Hand-written (D-089): one person per Telegram username in the team; people removed from the team keep theirs
-- for history and do not block it. Usernames are stored without «@» in lower case; phones as +380XXXXXXXXX.
CREATE UNIQUE INDEX "StaffUser_telegramUsername_active_key" ON "StaffUser" ("telegramUsername") WHERE "deletedAt" IS NULL;
ALTER TABLE "StaffUser" ADD CONSTRAINT "StaffUser_telegram_username" CHECK ("telegramUsername" IS NULL OR "telegramUsername" ~ '^[a-z][a-z0-9_]{3,31}$');
ALTER TABLE "StaffUser" ADD CONSTRAINT "StaffUser_phone" CHECK ("phone" IS NULL OR "phone" ~ '^\+380[1-9][0-9]{8}$');
