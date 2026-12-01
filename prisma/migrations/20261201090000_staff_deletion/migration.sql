-- Owner removes a person from the team for good (D-068), not only switches access off.
-- The row is kept: the audit log, broadcasts and notifications point to it, and history must
-- still say who did what. A deleted account has no access, login or password.
ALTER TABLE "StaffUser" ADD COLUMN "deletedAt" TIMESTAMPTZ(3);

-- Hand-written (Prisma does not see it): a deleted account can never be switched back on.
ALTER TABLE "StaffUser" ADD CONSTRAINT "StaffUser_deleted_inactive" CHECK (
  "deletedAt" IS NULL OR (
    "isActive" = false AND "telegramId" IS NULL AND "login" IS NULL AND "passwordHash" IS NULL
  )
);
