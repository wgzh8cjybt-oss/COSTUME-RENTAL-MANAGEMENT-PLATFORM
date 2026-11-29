import { DateTime } from "luxon";
import { BUSINESS_TZ, dbDateToLocal, kyivDateOf } from "@/lib/dates";
import type { RentalPeriod } from "../pricing";

/** Rebuilds the rental period stored on a booking. */
export function periodOfBooking(b: {
  deliveryMethod: "PICKUP" | "NOVA_POSHTA";
  startDate: Date;
  endDate: Date;
  pickupAt: Date | null;
  returnAt: Date | null;
}): RentalPeriod {
  const startDate = dbDateToLocal(b.startDate);
  const endDate = dbDateToLocal(b.endDate);
  if (b.deliveryMethod === "PICKUP") {
    if (!b.pickupAt || !b.returnAt) throw new Error("Pickup booking without times");
    return { method: "PICKUP", startDate, endDate, pickupAt: b.pickupAt, returnAt: b.returnAt };
  }
  return { method: "NOVA_POSHTA", startDate, endDate };
}

/** Same period moved by `days` calendar days (wall-clock times preserved). */
export function shiftPeriod(period: RentalPeriod, days: number): RentalPeriod {
  const shiftDate = (d: string) => DateTime.fromISO(d, { zone: "UTC" }).plus({ days }).toISODate()!;
  if (period.method === "PICKUP") {
    const pickupAt = DateTime.fromJSDate(period.pickupAt).setZone(BUSINESS_TZ).plus({ days }).toJSDate();
    const returnAt = DateTime.fromJSDate(period.returnAt).setZone(BUSINESS_TZ).plus({ days }).toJSDate();
    return { method: "PICKUP", startDate: kyivDateOf(pickupAt), endDate: kyivDateOf(returnAt), pickupAt, returnAt };
  }
  return { method: "NOVA_POSHTA", startDate: shiftDate(period.startDate), endDate: shiftDate(period.endDate) };
}
