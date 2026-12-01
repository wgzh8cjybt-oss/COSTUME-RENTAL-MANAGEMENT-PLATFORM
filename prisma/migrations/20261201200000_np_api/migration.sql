-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "codAmount" INTEGER,
ADD COLUMN     "recipientContactRef" TEXT,
ADD COLUMN     "recipientCounterpartyRef" TEXT,
ADD COLUMN     "waybillLeaseAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "NovaPoshtaWaybill" ADD COLUMN     "costOnSite" INTEGER,
ADD COLUMN     "estimatedDeliveryDate" DATE,
ADD COLUMN     "ref" TEXT;


-- Hand-written (D-078): cash on delivery from 1 UAH, the delivery cost Nova Poshta returns is never negative.
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_cod_amount" CHECK ("codAmount" IS NULL OR "codAmount" BETWEEN 100 AND 100000000);
ALTER TABLE "NovaPoshtaWaybill" ADD CONSTRAINT "NovaPoshtaWaybill_cost" CHECK ("costOnSite" IS NULL OR "costOnSite" >= 0);
