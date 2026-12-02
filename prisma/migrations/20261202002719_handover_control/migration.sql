-- CreateEnum
CREATE TYPE "HandoverCheckKind" AS ENUM ('HANDOVER', 'SHIPMENT');

-- CreateTable
CREATE TABLE "HandoverCheck" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "staffId" UUID,
    "kind" "HandoverCheckKind" NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "details" JSONB NOT NULL,
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HandoverCheck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HandoverCheck_bookingId_createdAt_idx" ON "HandoverCheck"("bookingId", "createdAt");

-- CreateIndex
CREATE INDEX "HandoverCheck_ok_reviewedAt_createdAt_idx" ON "HandoverCheck"("ok", "reviewedAt", "createdAt");

-- AddForeignKey
ALTER TABLE "HandoverCheck" ADD CONSTRAINT "HandoverCheck_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HandoverCheck" ADD CONSTRAINT "HandoverCheck_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "StaffUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written (D-092): checks are history — they are never deleted or rewritten, only marked as reviewed.
CREATE OR REPLACE FUNCTION "HandoverCheck_append_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'HandoverCheck rows are never deleted';
  END IF;
  IF NEW."bookingId" IS DISTINCT FROM OLD."bookingId" OR NEW."staffId" IS DISTINCT FROM OLD."staffId"
     OR NEW."kind" IS DISTINCT FROM OLD."kind" OR NEW."ok" IS DISTINCT FROM OLD."ok"
     OR NEW."details" IS DISTINCT FROM OLD."details" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'HandoverCheck rows are append-only: only the review can be set';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "HandoverCheck_append_only"
  BEFORE UPDATE OR DELETE ON "HandoverCheck"
  FOR EACH ROW EXECUTE FUNCTION "HandoverCheck_append_only"();
