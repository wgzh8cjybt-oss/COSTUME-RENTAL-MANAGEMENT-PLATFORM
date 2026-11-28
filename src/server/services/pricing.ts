import { diffDays, wallClockMinutes, type LocalDate } from "@/lib/dates";
import { percentOf, type Kopecks } from "@/lib/money";
import type { BusinessSettings, RentalDayMode } from "./settings";

/** Rental period as entered by the customer. Pickup has exact times; Nova Poshta has dates only. */
export type RentalPeriod =
  | { method: "PICKUP"; startDate: LocalDate; endDate: LocalDate; pickupAt: Date; returnAt: Date }
  | { method: "NOVA_POSHTA"; startDate: LocalDate; endDate: LocalDate };

const MINUTES_PER_DAY = 24 * 60;

/**
 * Billable days per the owner's rule (SPEC §10).
 * HOURS_24 with Nova Poshta: handover and return times are unknown, so they are assumed
 * to be the same clock time and the result equals end − start dates (D-024).
 */
export function billableDays(mode: RentalDayMode, period: RentalPeriod): number {
  const dateDiff = diffDays(period.startDate, period.endDate);
  switch (mode) {
    case "HOURS_24":
      if (period.method === "PICKUP") {
        return Math.max(1, Math.ceil(wallClockMinutes(period.pickupAt, period.returnAt) / MINUTES_PER_DAY));
      }
      return Math.max(1, dateDiff);
    case "NIGHTS":
      return Math.max(1, dateDiff);
    case "CALENDAR_DAYS":
      return dateDiff + 1;
  }
}

export type UnitPrice = { dayPrice: Kopecks; extraDayPrice: Kopecks | null; deposit: Kopecks };

type PriceSource = { dayPrice: number | null; extraDayPrice?: number | null; deposit: number | null };

/** Unit override → variant override → product price (D-020). */
export function resolveUnitPrice(
  product: { dayPrice: number; extraDayPrice: number | null; deposit: number },
  variant: PriceSource,
  unit: { dayPriceOverride: number | null; depositOverride: number | null },
): UnitPrice {
  return {
    dayPrice: unit.dayPriceOverride ?? variant.dayPrice ?? product.dayPrice,
    extraDayPrice: variant.extraDayPrice ?? product.extraDayPrice,
    deposit: unit.depositOverride ?? variant.deposit ?? product.deposit,
  };
}

/** First day at dayPrice, each further day at extraDayPrice (or dayPrice when not set). */
export function unitRent(days: number, price: UnitPrice): Kopecks {
  return price.dayPrice + (days - 1) * (price.extraDayPrice ?? price.dayPrice);
}

export type Quote = {
  billableDays: number;
  units: Array<UnitPrice & { rent: Kopecks }>;
  rentSubtotal: Kopecks;
  discountPercent: number;
  discountAmount: Kopecks;
  rentAmount: Kopecks;
  fees: Array<{ code: string; name: { uk: string; ru?: string }; amount: Kopecks }>;
  feesAmount: Kopecks;
  /** Null = not known (carrier tariff); shown separately and not included in totalDue. */
  deliveryAmount: Kopecks | null;
  depositAmount: Kopecks;
  totalDue: Kopecks;
};

export function buildQuote(input: {
  days: number;
  units: UnitPrice[];
  rental: BusinessSettings["rental"];
  deliveryAmount: Kopecks | null;
}): Quote {
  const units = input.units.map((u) => ({ ...u, rent: unitRent(input.days, u) }));
  const rentSubtotal = units.reduce((s, u) => s + u.rent, 0);
  const tier = input.rental.durationDiscounts
    .filter((d) => d.minDays <= input.days)
    .sort((a, b) => b.minDays - a.minDays)[0];
  const discountPercent = tier?.percent ?? 0;
  const discountAmount = percentOf(rentSubtotal, discountPercent);
  const rentAmount = rentSubtotal - discountAmount;
  const fees = input.rental.fees.map((f) => ({ code: f.code, name: f.name, amount: f.amount }));
  const feesAmount = fees.reduce((s, f) => s + f.amount, 0);
  const depositAmount = units.reduce((s, u) => s + u.deposit, 0);
  return {
    billableDays: input.days,
    units,
    rentSubtotal,
    discountPercent,
    discountAmount,
    rentAmount,
    fees,
    feesAmount,
    deliveryAmount: input.deliveryAmount,
    depositAmount,
    totalDue: rentAmount + feesAmount + (input.deliveryAmount ?? 0) + depositAmount,
  };
}

/** Overdue penalty per settings; null when the owner has not configured one. */
export function computeOverduePenalty(
  penalty: BusinessSettings["rental"]["overduePenalty"],
  lateDays: number,
  unitDayPrices: Kopecks[],
): Kopecks | null {
  if (!penalty || lateDays <= 0 || unitDayPrices.length === 0) return null;
  if (penalty.mode === "FIXED_PER_DAY") return penalty.amountPerDay * lateDays * unitDayPrices.length;
  return unitDayPrices.reduce((s, p) => s + percentOf(p, penalty.percent) * lateDays, 0);
}

/** Started late days measured on the Kyiv wall clock. */
export function lateDaysBetween(deadline: Date, handback: Date): number {
  const minutes = wallClockMinutes(deadline, handback);
  return minutes <= 0 ? 0 : Math.ceil(minutes / MINUTES_PER_DAY);
}
