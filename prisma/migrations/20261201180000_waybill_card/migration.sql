-- The TTN card of an order (D-074, owner 01.12.2026): what staff fill in for the Nova Poshta waybill.
-- Empty = taken from the order and the owner's settings. Additive only.

-- CreateEnum
CREATE TYPE "WaybillPayer" AS ENUM ('RECIPIENT', 'SENDER');

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "waybillDeclaredValue" INTEGER,
ADD COLUMN     "waybillDescription" TEXT,
ADD COLUMN     "waybillPayer" "WaybillPayer",
ADD COLUMN     "waybillSendDate" DATE;


-- Hand-written (Prisma does not see it): sane values only.
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_waybill_card" CHECK (
  ("waybillDeclaredValue" IS NULL OR "waybillDeclaredValue" BETWEEN 100 AND 100000000) AND
  ("waybillDescription" IS NULL OR char_length("waybillDescription") BETWEEN 2 AND 120)
);
