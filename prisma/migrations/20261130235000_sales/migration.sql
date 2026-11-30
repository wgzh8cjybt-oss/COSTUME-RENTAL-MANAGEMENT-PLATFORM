-- CreateEnum
CREATE TYPE "BookingKind" AS ENUM ('RENTAL', 'SALE');

-- AlterEnum
ALTER TYPE "LedgerEntryType" ADD VALUE 'SALE_CHARGE';

-- AlterEnum
ALTER TYPE "UnitState" ADD VALUE 'SOLD';

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "checkoutGroupId" UUID,
ADD COLUMN     "kind" "BookingKind" NOT NULL DEFAULT 'RENTAL',
ADD COLUMN     "saleAmount" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "returnDeadline" DROP NOT NULL;

-- AlterTable
ALTER TABLE "BookingItem" ADD COLUMN     "saleAmount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "BookingItemUnit" ADD COLUMN     "salePrice" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "salePrice" INTEGER;

-- CreateIndex
CREATE INDEX "Booking_checkoutGroupId_idx" ON "Booking"("checkoutGroupId");

-- ── Hand-written rules (Prisma does not see CHECK constraints; do not remove) ──
-- D-066: a purchase has no rental days, no deposit and no return; a rental keeps all its old rules.
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_amounts";
ALTER TABLE "Booking"
  ADD CONSTRAINT "Booking_amounts" CHECK (
    "rentAmount" >= 0 AND "discountAmount" >= 0 AND "feesAmount" >= 0 AND
    ("deliveryAmount" IS NULL OR "deliveryAmount" >= 0) AND "depositAmount" >= 0 AND "totalDue" >= 0 AND
    "saleAmount" >= 0 AND
    (("kind" = 'RENTAL' AND "billableDays" >= 1) OR ("kind" = 'SALE' AND "billableDays" = 0))),
  ADD CONSTRAINT "Booking_kind_rules" CHECK (
    ("kind" = 'RENTAL' AND "returnDeadline" IS NOT NULL AND "saleAmount" = 0) OR
    ("kind" = 'SALE' AND "returnDeadline" IS NULL AND "returnAt" IS NULL AND "rentAmount" = 0 AND
     "depositAmount" = 0 AND "prepaymentAmount" = 0));

ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_sale_amount" CHECK ("saleAmount" >= 0);
ALTER TABLE "BookingItemUnit" ADD CONSTRAINT "BookingItemUnit_sale_price" CHECK ("salePrice" >= 0);
ALTER TABLE "Product" ADD CONSTRAINT "Product_sale_price" CHECK ("salePrice" IS NULL OR "salePrice" > 0);
