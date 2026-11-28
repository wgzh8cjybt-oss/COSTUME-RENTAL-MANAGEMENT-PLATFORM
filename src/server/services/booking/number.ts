import type { Tx } from "@/server/db/tx";
import { kyivYearOf } from "@/lib/dates";

/**
 * Next booking number R-YYYY-NNNNNN. The per-year counter row is incremented inside the
 * booking transaction: numbers never repeat, and a rolled-back booking does not burn one.
 */
export async function nextBookingNumber(tx: Tx, now: Date): Promise<string> {
  const year = kyivYearOf(now);
  const rows = await tx.$queryRaw<{ lastValue: number }[]>`
    INSERT INTO "BookingNumberCounter" (year, "lastValue") VALUES (${year}, 1)
    ON CONFLICT (year) DO UPDATE SET "lastValue" = "BookingNumberCounter"."lastValue" + 1
    RETURNING "lastValue"`;
  const value = rows[0]!.lastValue;
  return `R-${year}-${String(value).padStart(6, "0")}`;
}
