import { diffDays, wallClockMinutes, type LocalDate } from "@/lib/dates";
import { percentOf, type Kopecks } from "@/lib/money";
import type { BusinessSettings, RentalDayMode } from "./settings";
import { DomainError } from "@/server/errors";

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

/** «Чим більше — тим вигідніше» (D-060): total price per day for N costumes of one category. */
export type QuantityTier = { quantity: number; dayPrice: Kopecks };
/** Identical costumes in one booking count together (key = product id); different costumes are not summed. */
export type QuantityGroup = { key: string; tiers: QuantityTier[] };

export type UnitPrice = {
  dayPrice: Kopecks;
  extraDayPrice: Kopecks | null;
  deposit: Kopecks;
  /** «Завдаток» of this piece (D-063); not part of the rent, counted towards the order. */
  prepayment?: Kopecks;
  quantityGroup?: QuantityGroup | null;
};

/** Owner's table from the database (JSON): valid rows only (from 2 costumes), sorted, one row per quantity. */
export function parseQuantityTiers(json: unknown): QuantityTier[] {
  if (!Array.isArray(json)) return [];
  const rows = new Map<number, number>();
  for (const r of json as Array<{ quantity?: unknown; dayPrice?: unknown }>) {
    if (Number.isInteger(r?.quantity) && Number.isInteger(r?.dayPrice) && (r.quantity as number) >= 2 && (r.dayPrice as number) >= 1) {
      rows.set(r.quantity as number, r.dayPrice as number);
    }
  }
  return [...rows].map(([quantity, dayPrice]) => ({ quantity, dayPrice })).sort((a, b) => a.quantity - b.quantity);
}

/** Group of a costume: the costume itself, when the owner filled in its quantity table (D-060). */
export function quantityGroupOf(product: { id: string; quantityPrices: unknown }): QuantityGroup | null {
  const tiers = parseQuantityTiers(product.quantityPrices);
  return tiers.length ? { key: product.id, tiers } : null;
}

/** Quantity tables as they were at booking time (price snapshot), by product id — for date changes. */
export function snapshotQuantityGroups(snapshot: unknown): Map<string, QuantityTier[]> {
  const list = (snapshot as { quantityDiscounts?: Array<{ key?: unknown; tiers?: unknown }> } | null)?.quantityDiscounts;
  const map = new Map<string, QuantityTier[]>();
  if (Array.isArray(list)) {
    for (const d of list) {
      const tiers = parseQuantityTiers(d?.tiers);
      if (typeof d?.key === "string" && tiers.length) map.set(d.key, tiers);
    }
  }
  return map;
}

/**
 * Price per day for `quantity` costumes of a group (D-060, owner's choice «2а»): the owner's row for
 * exactly that quantity; with no such row — the nearest smaller row plus the remaining costumes at their
 * regular price (group average); below the first row — the regular price. Rows start at 2 costumes, so
 * one costume always costs its card price. Never above the regular price: the table is only a discount.
 */
export function quantityDayPrice(tiers: QuantityTier[], quantity: number, regularDayTotal: Kopecks): Kopecks {
  const row = tiers.filter((t) => t.quantity <= quantity).sort((a, b) => b.quantity - a.quantity)[0];
  if (!row || quantity <= 0) return regularDayTotal;
  const rest = quantity - row.quantity;
  return Math.min(regularDayTotal, row.dayPrice + Math.round((regularDayTotal * rest) / quantity));
}

type PriceSource = { dayPrice: number | null; extraDayPrice?: number | null; deposit: number | null };

/**
 * Unit override → variant override → product price (D-020). A draft whose price the owner has not set
 * yet (D-071) cannot be priced, so it can never be booked; published costumes always have a price
 * (database rule "Product_priced_when_published").
 */
export function resolveUnitPrice(
  product: { id?: string; dayPrice: number | null; extraDayPrice: number | null; deposit: number | null; prepayment?: number },
  variant: PriceSource,
  unit: { dayPriceOverride: number | null; depositOverride: number | null },
): UnitPrice {
  const dayPrice = unit.dayPriceOverride ?? variant.dayPrice ?? product.dayPrice;
  const deposit = unit.depositOverride ?? variant.deposit ?? product.deposit;
  if (dayPrice === null || deposit === null) {
    throw new DomainError("UNAVAILABLE", "This costume has no price yet", { reason: "no_price", productId: product.id });
  }
  return { dayPrice, extraDayPrice: variant.extraDayPrice ?? product.extraDayPrice, deposit, prepayment: product.prepayment ?? 0 };
}

/** First day at dayPrice, each further day at extraDayPrice (or dayPrice when not set). */
export function unitRent(days: number, price: UnitPrice): Kopecks {
  return price.dayPrice + (days - 1) * (price.extraDayPrice ?? price.dayPrice);
}

export type QuantityDiscount = {
  key: string;
  quantity: number;
  regularDayPrice: Kopecks;
  dayPrice: Kopecks;
  amount: Kopecks;
  /** The owner's table at booking time: a later date change keeps these prices. */
  tiers: QuantityTier[];
};

export type Quote = {
  billableDays: number;
  units: Array<{ dayPrice: Kopecks; extraDayPrice: Kopecks | null; deposit: Kopecks; rent: Kopecks }>;
  rentSubtotal: Kopecks;
  /** «Чим більше — тим вигідніше» (D-060), included in discountAmount. */
  quantityDiscountAmount: Kopecks;
  quantityDiscounts: QuantityDiscount[];
  /** Duration discount percent (SPEC §10); applied after the quantity discount. */
  discountPercent: number;
  /** All discounts together (quantity + duration): rentAmount = rentSubtotal − discountAmount. */
  discountAmount: Kopecks;
  rentAmount: Kopecks;
  fees: Array<{ code: string; name: { uk: string; ru?: string }; amount: Kopecks }>;
  feesAmount: Kopecks;
  /** Null = not known (carrier tariff); shown separately and not included in totalDue. */
  deliveryAmount: Kopecks | null;
  depositAmount: Kopecks;
  totalDue: Kopecks;
  /**
   * «Завдаток» (D-063): Σ costume prepayment × pieces, paid when ordering and counted towards totalDue
   * (not on top of it); never more than totalDue.
   */
  prepaymentAmount: Kopecks;
};

export function buildQuote(input: {
  days: number;
  units: UnitPrice[];
  rental: BusinessSettings["rental"];
  deliveryAmount: Kopecks | null;
}): Quote {
  const units = input.units.map((u) => ({
    dayPrice: u.dayPrice, extraDayPrice: u.extraDayPrice, deposit: u.deposit, rent: unitRent(input.days, u),
  }));
  const rentSubtotal = units.reduce((s, u) => s + u.rent, 0);

  // Quantity discount per group: the group's rent scaled by (table price ÷ regular price) for a day.
  const groups = new Map<string, { tiers: QuantityTier[]; indexes: number[] }>();
  input.units.forEach((u, i) => {
    if (!u.quantityGroup?.tiers.length) return;
    const g = groups.get(u.quantityGroup.key) ?? { tiers: u.quantityGroup.tiers, indexes: [] };
    g.indexes.push(i);
    groups.set(u.quantityGroup.key, g);
  });
  const quantityDiscounts: QuantityDiscount[] = [];
  for (const [key, g] of groups) {
    const regularDayPrice = g.indexes.reduce((s, i) => s + units[i]!.dayPrice, 0);
    const dayPrice = quantityDayPrice(g.tiers, g.indexes.length, regularDayPrice);
    if (regularDayPrice <= 0 || dayPrice >= regularDayPrice) continue;
    const groupRent = g.indexes.reduce((s, i) => s + units[i]!.rent, 0);
    const amount = groupRent - Math.round((groupRent * dayPrice) / regularDayPrice);
    if (amount > 0) quantityDiscounts.push({ key, quantity: g.indexes.length, regularDayPrice, dayPrice, amount, tiers: g.tiers });
  }
  const quantityDiscountAmount = quantityDiscounts.reduce((s, d) => s + d.amount, 0);

  const tier = input.rental.durationDiscounts
    .filter((d) => d.minDays <= input.days)
    .sort((a, b) => b.minDays - a.minDays)[0];
  const discountPercent = tier?.percent ?? 0;
  const discountAmount = quantityDiscountAmount + percentOf(rentSubtotal - quantityDiscountAmount, discountPercent);
  const rentAmount = rentSubtotal - discountAmount;
  const fees = input.rental.fees.map((f) => ({ code: f.code, name: f.name, amount: f.amount }));
  const feesAmount = fees.reduce((s, f) => s + f.amount, 0);
  const depositAmount = units.reduce((s, u) => s + u.deposit, 0);
  const totalDue = rentAmount + feesAmount + (input.deliveryAmount ?? 0) + depositAmount;
  const prepaymentAmount = Math.min(totalDue, input.units.reduce((s, u) => s + (u.prepayment ?? 0), 0));
  return {
    billableDays: input.days,
    units,
    rentSubtotal,
    quantityDiscountAmount,
    quantityDiscounts,
    discountPercent,
    discountAmount,
    rentAmount,
    fees,
    feesAmount,
    deliveryAmount: input.deliveryAmount,
    depositAmount,
    totalDue,
    prepaymentAmount,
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
