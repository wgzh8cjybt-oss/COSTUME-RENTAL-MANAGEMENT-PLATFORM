-- D-063: «Завдаток» (prepayment) — set per costume by the owner, paid when ordering.
-- Additive only: existing costumes and bookings get 0 (no prepayment).
ALTER TABLE "Product" ADD COLUMN "prepayment" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Booking" ADD COLUMN "prepaymentAmount" INTEGER NOT NULL DEFAULT 0;

-- Manual SQL (Prisma does not see CHECK constraints — do not remove).
ALTER TABLE "Product" ADD CONSTRAINT "Product_prepayment" CHECK ("prepayment" >= 0);
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_prepayment" CHECK ("prepaymentAmount" >= 0);
