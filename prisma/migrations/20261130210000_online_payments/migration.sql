-- D-064: online card payments through monobank acquiring. Additive only.
ALTER TYPE "MoneyMethod" ADD VALUE 'ONLINE_CARD';

CREATE TYPE "PaymentPurpose" AS ENUM ('PREPAYMENT', 'BALANCE');

CREATE TABLE "PaymentIntent" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'MONOBANK',
    "invoiceId" TEXT NOT NULL,
    "pageUrl" TEXT NOT NULL,
    "purpose" "PaymentPurpose" NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'created',
    "failureReason" TEXT,
    "providerModifiedAt" TIMESTAMPTZ(3),
    "recordedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PaymentIntent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PaymentIntent_invoiceId_key" ON "PaymentIntent"("invoiceId");
CREATE INDEX "PaymentIntent_bookingId_idx" ON "PaymentIntent"("bookingId");
CREATE INDEX "PaymentIntent_status_createdAt_idx" ON "PaymentIntent"("status", "createdAt");

ALTER TABLE "PaymentIntent" ADD CONSTRAINT "PaymentIntent_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Manual SQL (Prisma does not see CHECK constraints — do not remove).
ALTER TABLE "PaymentIntent" ADD CONSTRAINT "PaymentIntent_amount" CHECK ("amount" > 0);
