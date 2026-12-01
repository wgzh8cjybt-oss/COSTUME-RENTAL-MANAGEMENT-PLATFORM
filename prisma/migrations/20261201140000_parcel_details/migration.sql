-- Weight and number of seats of a Nova Poshta parcel, entered when packing (D-072, owner 01.12.2026:
-- «вводить при упаковке»). They go into the waybill (TTN). Empty until someone packs the order.
ALTER TABLE "Delivery" ADD COLUMN "parcelWeightG" INTEGER;
ALTER TABLE "Delivery" ADD COLUMN "parcelSeats" INTEGER;

-- Hand-written (Prisma does not see it): sane values only.
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_parcel" CHECK (
  ("parcelWeightG" IS NULL OR "parcelWeightG" BETWEEN 1 AND 1000000) AND
  ("parcelSeats" IS NULL OR "parcelSeats" BETWEEN 1 AND 100)
);
