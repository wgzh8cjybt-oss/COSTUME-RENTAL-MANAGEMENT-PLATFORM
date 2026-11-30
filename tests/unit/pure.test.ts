import { describe, expect, it } from "vitest";
import { kyivLocalToInstant, wallClockMinutes } from "@/lib/dates";
import { normalizeUaPhone } from "@/lib/phone";
import { formatUAH, percentOf } from "@/lib/money";
import { dobyUk, formatMoney } from "@/client/format";
import { billableDays, buildQuote, computeOverduePenalty, lateDaysBetween } from "@/server/services/pricing";
import { computeBalances, deriveDepositStatus, derivePaymentStatus } from "@/server/services/ledger";
import { canTransition } from "@/server/services/booking/status";
import { settingsSchema } from "@/server/services/settings";

const pickup = (a: string, b: string) => ({
  method: "PICKUP" as const, startDate: a.slice(0, 10), endDate: b.slice(0, 10),
  pickupAt: kyivLocalToInstant(a), returnAt: kyivLocalToInstant(b),
});

describe("billable days (SPEC §10)", () => {
  it("HOURS_24 counts each started 24h period on the Kyiv wall clock", () => {
    expect(billableDays("HOURS_24", pickup("2026-12-20T10:00", "2026-12-22T10:00"))).toBe(2);
    expect(billableDays("HOURS_24", pickup("2026-12-20T10:00", "2026-12-22T10:01"))).toBe(3);
    expect(billableDays("HOURS_24", pickup("2026-12-20T10:00", "2026-12-20T15:00"))).toBe(1);
  });
  it("HOURS_24 is not shifted by DST changes in Kyiv", () => {
    // 25.10.2026: clocks go back (25 h day); 29.03.2026: forward (23 h day).
    expect(billableDays("HOURS_24", pickup("2026-10-24T10:00", "2026-10-25T10:00"))).toBe(1);
    expect(billableDays("HOURS_24", pickup("2026-03-28T10:00", "2026-03-29T10:00"))).toBe(1);
    expect(wallClockMinutes(kyivLocalToInstant("2026-10-24T10:00"), kyivLocalToInstant("2026-10-25T10:00"))).toBe(1440);
  });
  it("HOURS_24 with Nova Poshta equals the date difference (macro example 20–22 Dec = 2 days)", () => {
    expect(billableDays("HOURS_24", { method: "NOVA_POSHTA", startDate: "2026-12-20", endDate: "2026-12-22" })).toBe(2);
  });
  it("NIGHTS and CALENDAR_DAYS modes", () => {
    const np = { method: "NOVA_POSHTA" as const, startDate: "2026-12-20", endDate: "2026-12-22" };
    expect(billableDays("NIGHTS", np)).toBe(2);
    expect(billableDays("CALENDAR_DAYS", np)).toBe(3);
  });
});

describe("quote", () => {
  const rental = settingsSchema.parse({}).rental;
  it("rent = day price × days, deposit separate, delivery unknown stays out of total", () => {
    const q = buildQuote({ days: 2, units: [{ dayPrice: 80_000, extraDayPrice: null, deposit: 200_000 }], rental, deliveryAmount: null });
    expect(q.rentAmount).toBe(160_000);
    expect(q.depositAmount).toBe(200_000);
    expect(q.totalDue).toBe(360_000); // 1 600 + 2 000 ₴ as in the owner's mock-up
  });
  it("applies the best duration discount tier and extra-day price", () => {
    const q = buildQuote({
      days: 5,
      units: [{ dayPrice: 100_000, extraDayPrice: 50_000, deposit: 0 }],
      rental: { ...rental, durationDiscounts: [{ minDays: 3, percent: 5 }, { minDays: 5, percent: 10 }] },
      deliveryAmount: 0,
    });
    expect(q.rentSubtotal).toBe(300_000);
    expect(q.discountAmount).toBe(30_000);
    expect(q.rentAmount).toBe(270_000);
  });
  it("penalty only when configured", () => {
    expect(computeOverduePenalty(null, 2, [80_000])).toBeNull();
    expect(computeOverduePenalty({ mode: "FIXED_PER_DAY", amountPerDay: 10_000 }, 2, [80_000, 50_000])).toBe(40_000);
    expect(computeOverduePenalty({ mode: "DAY_PRICE_PERCENT", percent: 50 }, 3, [80_000])).toBe(120_000);
    expect(lateDaysBetween(new Date("2026-12-12T08:00:00Z"), new Date("2026-12-13T14:00:00Z"))).toBe(2);
  });
  it("Ukrainian «доба» after numbers", () => {
    expect([1, 2, 4, 5, 11, 12, 21, 22, 25].map((n) => dobyUk(n))).toEqual(["доба", "доби", "доби", "діб", "діб", "діб", "доба", "доби", "діб"]);
    expect(dobyUk(1, true)).toBe("добу");
    expect(dobyUk(21, true)).toBe("добу");
  });
  it("money is shown with kopecks only when there are any", () => {
    const plain = (s: string) => s.replace(/\s/g, " ");
    expect(plain(formatUAH(160_000))).toBe("1 600 ₴");
    expect(plain(formatUAH(295_050))).toBe("2 950,50 ₴");
    expect(plain(formatUAH(143_605))).toBe("1 436,05 ₴");
    expect(plain(formatMoney(43_800))).toBe("438 ₴");
    expect(plain(formatMoney(295_050))).toBe("2 950,50 ₴");
  });
  it("percent rounding to kopecks", () => {
    expect(percentOf(333, 10)).toBe(33);
    expect(percentOf(335, 10)).toBe(34);
  });
});

describe("phones", () => {
  it("normalizes Ukrainian numbers to +380", () => {
    expect(normalizeUaPhone("067 123 45 67")).toBe("+380671234567");
    expect(normalizeUaPhone("(067) 123-45-67")).toBe("+380671234567");
    expect(normalizeUaPhone("380671234567")).toBe("+380671234567");
    expect(normalizeUaPhone("+48 123 456 789")).toBeNull();
  });
});

describe("ledger status derivation", () => {
  const e = (id: string, type: Parameters<typeof computeBalances>[0][number]["type"], amount: number, rev: string | null = null) =>
    ({ id, type, amount, reversesEntryId: rev });
  it("payment status is independent from deposit", () => {
    const b = computeBalances([e("1", "RENT_CHARGE", 1000), e("2", "DEPOSIT_RECEIVED", 2000)]);
    expect(derivePaymentStatus(b)).toBe("UNPAID");
    expect(deriveDepositStatus(b)).toBe("PAID");
  });
  it("partial / full / refunded payment and reversals", () => {
    expect(derivePaymentStatus(computeBalances([e("1", "RENT_CHARGE", 1000), e("2", "PAYMENT", 400)]))).toBe("PARTIALLY_PAID");
    expect(derivePaymentStatus(computeBalances([e("1", "RENT_CHARGE", 1000), e("2", "PAYMENT", 1000)]))).toBe("PAID");
    expect(derivePaymentStatus(computeBalances([e("1", "RENT_CHARGE", 1000), e("2", "PAYMENT", 1000), e("3", "CUSTOMER_REFUND", 1000)]))).toBe("REFUNDED");
    expect(derivePaymentStatus(computeBalances([e("1", "RENT_CHARGE", 1000), e("2", "PAYMENT", 1000), e("3", "REVERSAL", 1000, "2")]))).toBe("UNPAID");
  });
  it("deposit statuses", () => {
    const base = [e("1", "DEPOSIT_RECEIVED", 2000)];
    expect(deriveDepositStatus(computeBalances([...base, e("2", "DEPOSIT_REFUND", 500)]))).toBe("PARTIALLY_REFUNDED");
    expect(deriveDepositStatus(computeBalances([...base, e("2", "DEPOSIT_REFUND", 2000)]))).toBe("REFUNDED");
    expect(deriveDepositStatus(computeBalances([...base, e("2", "DEPOSIT_WITHHOLD", 2000)]))).toBe("WITHHELD");
    expect(deriveDepositStatus(computeBalances([...base, e("2", "DEPOSIT_WITHHOLD", 500), e("3", "DEPOSIT_REFUND", 1500)]))).toBe("PARTIALLY_REFUNDED");
  });
});

describe("status machine", () => {
  it("rejects arbitrary jumps and method-specific transitions", () => {
    expect(canTransition("RESERVED", "RETURNED", "PICKUP")).toBe(false);
    expect(canTransition("READY_TO_SHIP", "SHIPPED_TO_CUSTOMER", "PICKUP")).toBe(false);
    expect(canTransition("READY_TO_SHIP", "RENTAL_ACTIVE", "NOVA_POSHTA")).toBe(false);
    expect(canTransition("READY_TO_SHIP", "SHIPPED_TO_CUSTOMER", "NOVA_POSHTA")).toBe(true);
    expect(canTransition("COMPLETED", "CANCELLED", "PICKUP")).toBe(false);
  });
});

describe("settings", () => {
  it("never invents financial values: only owner decisions have defaults", () => {
    const s = settingsSchema.parse({});
    expect(s.rental.dayMode).toBe("HOURS_24"); // owner, D-024
    expect(s.rental.minRentalHours).toBe(24); // owner, D-049
    expect(s.pickup.weekdays).toEqual([1, 2, 3, 4, 5, 6]); // owner, D-038
    expect(s.pickup.openTime).toBeNull();
    expect(s.notifications.returnReminderHours).toEqual([24, 4, 2]); // owner, D-044
    expect(s.buffers.beforeHours).toBeNull();
    expect(s.prepayment).toEqual({ enabled: false, holdMinutes: null });
    expect(s.rental.overduePenalty).toBeNull();
  });
  it("prepayment cannot be enabled without a term", () => {
    expect(settingsSchema.safeParse({ prepayment: { enabled: true } }).success).toBe(false);
  });
});
