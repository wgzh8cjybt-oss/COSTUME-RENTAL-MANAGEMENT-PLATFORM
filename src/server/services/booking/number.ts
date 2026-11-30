import type { Tx } from "@/server/db/tx";
import { kyivYearOf } from "@/lib/dates";

/**
 * Next order number R-YYYY-NNNNNN (rental) or S-YYYY-NNNNNN (purchase, D-066): one counter for both.
 * The per-year counter row is incremented inside the order transaction: numbers never repeat, and a
 * rolled-back order does not burn one.
 */
export async function nextBookingNumber(tx: Tx, now: Date, prefix: "R" | "S" = "R"): Promise<string> {
  const year = kyivYearOf(now);
  const rows = await tx.$queryRaw<{ lastValue: number }[]>`
    INSERT INTO "BookingNumberCounter" (year, "lastValue") VALUES (${year}, 1)
    ON CONFLICT (year) DO UPDATE SET "lastValue" = "BookingNumberCounter"."lastValue" + 1
    RETURNING "lastValue"`;
  const value = rows[0]!.lastValue;
  return `${prefix}-${year}-${String(value).padStart(6, "0")}`;
}
