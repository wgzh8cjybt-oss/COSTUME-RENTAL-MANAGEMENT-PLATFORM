import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { localDateToDb } from "@/lib/dates";
import { getPrisma } from "@/server/db/client";
import { withTransaction, type Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { computeOccupancy, createBookingAllocation, pickUnits, releaseAllocations, returnDeadline } from "../availability";
import { audit } from "../audit";
import { lockBooking, postEntry, refreshMoneyStatus } from "../ledger";
import { notifyCustomer, Template } from "../notifications";
import { buildQuote, quantityGroupOf, resolveUnitPrice, snapshotQuantityGroups, type Quote, type UnitPrice } from "../pricing";
import { getSettings, requireBookingRules } from "../settings";
import { bookingLinesSchema, buildPeriod, loadLines, validateRentalTerms, type UnavailableLine } from "./create";
import { periodOfBooking } from "./period";
import { moveSlotToAnotherUnit } from "./relocate";
import { OUT_WITH_CUSTOMER, PRE_HANDOVER, PREPARED } from "./status";
import { parseInput } from "@/server/validation";

/** Admin changes to an existing booking (SPEC §15: change dates, change items, reassign unit). */

export const changeDatesInput = z.object({
  bookingId: z.uuid(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  pickupAt: z.string().optional(),
  returnAt: z.string().optional(),
  reason: z.string().max(500).optional(),
});

/**
 * Re-checks availability atomically for the new period. Before hand-over other units may be
 * used; once units are prepared or with the customer only the same units are allowed and,
 * when out with the customer, only the end can move (extension / earlier return).
 * Rent is re-priced with the unit prices fixed at booking; the difference is a CHARGE_ADJUSTMENT.
 */
export async function changeBookingDates(actor: Actor, raw: z.input<typeof changeDatesInput>, opts: { now?: Date } = {}) {
  const input = parseInput(changeDatesInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.change_dates");
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const settings = await getSettings(db);

  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      include: {
        items: {
          where: { isActive: true },
          include: { product: true, variant: true, units: { where: { isActive: true }, include: { allocations: { where: { active: true } } } } },
        },
      },
    });
    if (booking.kind === "SALE") throw new DomainError("INVALID_TRANSITION", "A purchase has no rental dates");
    const preHandover = PRE_HANDOVER.includes(booking.status);
    const sameUnitsOnly = PREPARED.includes(booking.status) || OUT_WITH_CUSTOMER.includes(booking.status);
    if (!preHandover && !sameUnitsOnly) {
      throw new DomainError("INVALID_TRANSITION", `Dates cannot be changed in status ${booking.status}`);
    }
    const current = periodOfBooking(booking);
    const period = buildPeriod({
      deliveryMethod: booking.deliveryMethod,
      startDate: input.startDate ?? current.startDate,
      endDate: input.endDate ?? current.endDate,
      pickupAt: input.pickupAt ?? (current.method === "PICKUP" ? toKyivLocal(current.pickupAt) : undefined),
      returnAt: input.returnAt ?? (current.method === "PICKUP" ? toKyivLocal(current.returnAt) : undefined),
    });
    if (OUT_WITH_CUSTOMER.includes(booking.status)) {
      const startChanged =
        period.startDate !== current.startDate ||
        (period.method === "PICKUP" && current.method === "PICKUP" && period.pickupAt.getTime() !== current.pickupAt.getTime());
      if (startChanged) throw new DomainError("VALIDATION", "Only the end of an active rental can be changed");
    }
    const rules = requireBookingRules(settings, booking.deliveryMethod);
    const lines = booking.items.map((i) => ({ variant: { ...i.variant, product: i.product }, quantity: i.units.length }));
    // Lead time only matters when the start moves.
    const days = validateRentalTerms(lines, period, rules, preHandover ? now : new Date(0), settings.rental.minRentalHours);

    // Deterministic lock order: by current unit id.
    const slots = booking.items
      .flatMap((i) => i.units.map((u) => ({ slot: u, item: i })))
      .sort((a, b) => a.slot.unitId.localeCompare(b.slot.unitId));
    await releaseAllocations(tx, { bookingItemUnitId: { in: slots.map((s) => s.slot.id) } }, "dates_changed", now);

    const unavailable: UnavailableLine[] = [];
    for (const { slot, item } of slots) {
      const occ = computeOccupancy(period, rules, item.product);
      const [unit] = await pickUnits(tx, {
        variantId: item.variantId,
        quantity: 1,
        occ,
        isInflatable: item.product.isInflatable,
        preferUnitIds: [slot.unitId],
        excludeUnitIds: sameUnitsOnly ? [] : slots.filter((s) => s.slot.id !== slot.id).map((s) => s.slot.unitId),
      });
      if (!unit || (sameUnitsOnly && unit.id !== slot.unitId)) {
        unavailable.push({ variantId: item.variantId, productId: item.productId, requested: 1, available: 0 });
        continue;
      }
      await createBookingAllocation(tx, { unitId: unit.id, bookingItemUnitId: slot.id, occ, createdById: actorId(actor) });
      if (unit.id !== slot.unitId) await tx.bookingItemUnit.update({ where: { id: slot.id }, data: { unitId: unit.id } });
    }
    if (unavailable.length) {
      throw new DomainError("UNAVAILABLE", "Units are not available for the new dates", { lines: unavailable });
    }

    // Booking-time prices: the slot prices and each costume's quantity table from the price snapshot (D-060).
    const snapshotGroups = snapshotQuantityGroups(booking.pricingSnapshot);
    const unitPrices: UnitPrice[] = slots.map(({ slot, item }) => {
      const tiers = snapshotGroups.get(item.productId);
      return {
        dayPrice: slot.dayPrice, extraDayPrice: slot.extraDayPrice, deposit: slot.depositAmount,
        quantityGroup: tiers ? { key: item.productId, tiers } : null,
      };
    });
    const computed = buildQuote({ days, units: unitPrices, rental: settings.rental, deliveryAmount: booking.deliveryAmount });
    // Prices changed by hand (D-061): the agreed rent per day stays when the dates move; the deposit
    // was spread over the slots, so the computed deposit already is the agreed one.
    const manual = manualPricesOf(booking.pricingSnapshot);
    const manualRent = manual?.rentPerDay !== undefined ? Math.round(manual.rentPerDay * days) : null;
    const priced: Quote = manualRent === null ? computed : {
      ...computed, rentAmount: manualRent, discountAmount: Math.max(0, computed.rentSubtotal - manualRent),
    };
    // The prepayment (D-063) does not depend on the dates: the booking keeps its amount.
    const quote: Quote = { ...priced, prepaymentAmount: booking.prepaymentAmount };
    // Fees stay as charged at booking time.
    const totalDue = quote.rentAmount + booking.feesAmount + (booking.deliveryAmount ?? 0) + quote.depositAmount;
    const diff = quote.rentAmount - booking.rentAmount;
    if (diff !== 0) {
      await postEntry(tx, actor, { bookingId: booking.id, type: "CHARGE_ADJUSTMENT", amount: diff, reason: "dates_changed", occurredAt: now });
    }
    // `quote.units` follows the order of `slots`.
    for (const [idx, { slot }] of slots.entries()) {
      await tx.bookingItemUnit.update({ where: { id: slot.id }, data: { rentAmount: quote.units[idx]!.rent } });
    }
    for (const item of booking.items) {
      const rent = slots.reduce((s, x, idx) => (x.item.id === item.id ? s + quote.units[idx]!.rent : s), 0);
      await tx.bookingItem.update({ where: { id: item.id }, data: { rentAmount: rent } });
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        startDate: localDateToDb(period.startDate),
        endDate: localDateToDb(period.endDate),
        pickupAt: period.method === "PICKUP" ? period.pickupAt : null,
        returnAt: period.method === "PICKUP" ? period.returnAt : null,
        returnDeadline: returnDeadline(period),
        billableDays: days,
        rentAmount: quote.rentAmount,
        discountAmount: quote.discountAmount,
        totalDue,
        pricingSnapshot: {
          ...quote, fees: (booking.pricingSnapshot as { fees?: unknown })?.fees ?? [], totalDue, ...(manual ? { manual } : {}),
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await refreshMoneyStatus(tx, booking.id);
    const eventKey = randomUUID();
    await audit(tx, actor, "booking.change_dates", { type: "Booking", id: booking.id }, {
      from: { startDate: current.startDate, endDate: current.endDate },
      to: { startDate: period.startDate, endDate: period.endDate },
      rentDiff: diff, reason: input.reason ?? null,
    });
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.BOOKING_DATES_CHANGED, eventKey,
      payload: { number: booking.number, startDate: period.startDate, endDate: period.endDate, rentAmount: quote.rentAmount },
    });
    return { billableDays: days, rentAmount: quote.rentAmount, rentDiff: diff };
  });
}

function toKyivLocal(instant: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(instant).replace(" ", "T");
}

/** A manual price change kept in the price snapshot (D-061). */
export type ManualPrices = { rentPerDay?: number; depositAmount?: number; reason: string; at: string };

export function manualPricesOf(snapshot: unknown): ManualPrices | null {
  const m = (snapshot as { manual?: Partial<ManualPrices> } | null)?.manual;
  if (!m || typeof m !== "object" || typeof m.reason !== "string") return null;
  return {
    ...(typeof m.rentPerDay === "number" && Number.isFinite(m.rentPerDay) && m.rentPerDay >= 0 ? { rentPerDay: m.rentPerDay } : {}),
    ...(typeof m.depositAmount === "number" ? { depositAmount: m.depositAmount } : {}),
    reason: m.reason,
    at: typeof m.at === "string" ? m.at : "",
  };
}

/**
 * Splits `total` kopecks in proportion to `weights` (equally when all weights are 0); the parts add up
 * to `total` exactly (largest remainders get the leftover kopecks, earlier slots first on ties).
 */
export function splitProportionally(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((s, w) => s + w, 0);
  const raw = weights.map((w) => (sum > 0 ? (total * w) / sum : total / weights.length));
  const parts = raw.map(Math.floor);
  let left = total - parts.reduce((s, p) => s + p, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i]! += 1;
    left -= 1;
  }
  return parts;
}

export const changePricesInput = z
  .object({
    bookingId: z.uuid(),
    /** Rent for the whole order, kopecks; omitted = unchanged. */
    rentAmount: z.int().min(0).max(1_000_000_000).optional(),
    /** Deposit for the whole order, kopecks; omitted = unchanged. */
    depositAmount: z.int().min(0).max(1_000_000_000).optional(),
    /** «Завдаток» for the whole order, kopecks; omitted = unchanged (D-063). */
    prepaymentAmount: z.int().min(0).max(1_000_000_000).optional(),
    /** Purchase only (D-066): the price of the whole purchase, kopecks. */
    saleAmount: z.int().min(0).max(1_000_000_000).optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .refine((v) => v.rentAmount !== undefined || v.depositAmount !== undefined || v.prepaymentAmount !== undefined || v.saleAmount !== undefined, {
    message: "nothing-to-change",
  });

/**
 * The owner changes the prices of an existing order (D-061): the rent for the whole order — a discount
 * or a surcharge, posted to the journal as a CHARGE_ADJUSTMENT — and the deposit, spread over the
 * costumes in proportion to their deposits. A reason is required; the customer is notified.
 * Setting the same values again changes nothing (safe to repeat).
 */
export async function changeBookingPrices(actor: Actor, raw: z.input<typeof changePricesInput>, opts: { now?: Date } = {}) {
  const input = parseInput(changePricesInput, raw);
  await authorize(actor, Permission.FINANCE, "booking.change_prices");
  const now = opts.now ?? new Date();
  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      include: {
        items: {
          where: { isActive: true },
          orderBy: { sortOrder: "asc" },
          include: { units: { where: { isActive: true }, orderBy: { createdAt: "asc" } } },
        },
      },
    });
    if (booking.status === "CANCELLED" || booking.status === "COMPLETED") {
      throw new DomainError("INVALID_TRANSITION", `Prices cannot be changed in status ${booking.status}`);
    }
    if (booking.kind === "SALE") return changeSalePrice(tx, actor, booking, input, now);
    if (input.saleAmount !== undefined) throw new DomainError("VALIDATION", "A rental has no sale price");
    const rent = input.rentAmount ?? booking.rentAmount;
    const deposit = input.depositAmount ?? booking.depositAmount;
    const prepayment = input.prepaymentAmount ?? booking.prepaymentAmount;
    if (rent === booking.rentAmount && deposit === booking.depositAmount && prepayment === booking.prepaymentAmount) {
      return { changed: false, rentAmount: rent, depositAmount: deposit, prepaymentAmount: prepayment, totalDue: booking.totalDue, rentDiff: 0 };
    }

    const diff = rent - booking.rentAmount;
    if (diff !== 0) {
      await postEntry(tx, actor, { bookingId: booking.id, type: "CHARGE_ADJUSTMENT", amount: diff, reason: `price_changed: ${input.reason}`, occurredAt: now });
    }
    if (deposit !== booking.depositAmount) {
      // Per costume amounts stay consistent with the total (the order card, later date changes).
      const slots = booking.items.flatMap((i) => i.units);
      const shares = splitProportionally(deposit, slots.map((x) => x.depositAmount));
      const shareOf = new Map(slots.map((x, k) => [x.id, shares[k]!]));
      for (const x of slots) {
        if (x.depositAmount !== shareOf.get(x.id)) await tx.bookingItemUnit.update({ where: { id: x.id }, data: { depositAmount: shareOf.get(x.id)! } });
      }
      for (const item of booking.items) {
        const sum = item.units.reduce((acc, x) => acc + shareOf.get(x.id)!, 0);
        if (sum !== item.depositAmount) await tx.bookingItem.update({ where: { id: item.id }, data: { depositAmount: sum } });
      }
    }

    const snapshot = (booking.pricingSnapshot ?? {}) as Record<string, unknown>;
    const previous = manualPricesOf(snapshot);
    const manual: ManualPrices = {
      ...(diff !== 0 ? { rentPerDay: rent / booking.billableDays } : previous?.rentPerDay !== undefined ? { rentPerDay: previous.rentPerDay } : {}),
      ...(deposit !== booking.depositAmount ? { depositAmount: deposit } : previous?.depositAmount !== undefined ? { depositAmount: previous.depositAmount } : {}),
      reason: input.reason,
      at: now.toISOString(),
    };
    const rentSubtotal = typeof snapshot.rentSubtotal === "number" ? snapshot.rentSubtotal : booking.rentAmount + booking.discountAmount;
    const totalDue = rent + booking.feesAmount + (booking.deliveryAmount ?? 0) + deposit;
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        rentAmount: rent,
        discountAmount: Math.max(0, rentSubtotal - rent),
        depositAmount: deposit,
        prepaymentAmount: Math.min(prepayment, totalDue),
        totalDue,
        pricingSnapshot: {
          ...snapshot, rentAmount: rent, depositAmount: deposit, prepaymentAmount: Math.min(prepayment, totalDue), totalDue, manual,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await refreshMoneyStatus(tx, booking.id);
    await audit(tx, actor, "booking.change_prices", { type: "Booking", id: booking.id }, {
      from: { rentAmount: booking.rentAmount, depositAmount: booking.depositAmount, prepaymentAmount: booking.prepaymentAmount },
      to: { rentAmount: rent, depositAmount: deposit, prepaymentAmount: Math.min(prepayment, totalDue) },
      reason: input.reason,
    });
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.BOOKING_PRICES_CHANGED, eventKey: randomUUID(),
      payload: { number: booking.number, rentAmount: rent, depositAmount: deposit },
    });
    return { changed: true, rentAmount: rent, depositAmount: deposit, prepaymentAmount: Math.min(prepayment, totalDue), totalDue, rentDiff: diff };
  });
}

type PricedBooking = Prisma.BookingGetPayload<{ include: { items: { include: { units: true } } } }>;

/**
 * A purchase has one price (D-066): the owner may change it by hand with a reason, like the rent of a
 * rental (D-061). The difference goes to the journal as a charge adjustment; per unit prices follow.
 */
async function changeSalePrice(tx: Tx, actor: Actor, booking: PricedBooking, input: z.infer<typeof changePricesInput>, now: Date) {
  if (input.rentAmount !== undefined || input.depositAmount !== undefined || input.prepaymentAmount !== undefined) {
    throw new DomainError("VALIDATION", "A purchase has only its price (no rent, deposit or prepayment)");
  }
  const sale = input.saleAmount ?? booking.saleAmount;
  if (sale === booking.saleAmount) {
    return { changed: false, saleAmount: sale, rentAmount: 0, depositAmount: 0, prepaymentAmount: 0, totalDue: booking.totalDue, rentDiff: 0 };
  }
  const diff = sale - booking.saleAmount;
  await postEntry(tx, actor, { bookingId: booking.id, type: "CHARGE_ADJUSTMENT", amount: diff, reason: `price_changed: ${input.reason}`, occurredAt: now });
  const slots = booking.items.flatMap((i) => i.units);
  const shares = splitProportionally(sale, slots.map((x) => x.salePrice));
  const shareOf = new Map(slots.map((x, k) => [x.id, shares[k]!]));
  for (const x of slots) {
    if (x.salePrice !== shareOf.get(x.id)) await tx.bookingItemUnit.update({ where: { id: x.id }, data: { salePrice: shareOf.get(x.id)! } });
  }
  for (const item of booking.items) {
    const sum = item.units.reduce((acc, x) => acc + shareOf.get(x.id)!, 0);
    if (sum !== item.saleAmount) await tx.bookingItem.update({ where: { id: item.id }, data: { saleAmount: sum } });
  }
  const snapshot = (booking.pricingSnapshot ?? {}) as Record<string, unknown>;
  const totalDue = sale + (booking.deliveryAmount ?? 0);
  await tx.booking.update({
    where: { id: booking.id },
    data: {
      saleAmount: sale,
      totalDue,
      pricingSnapshot: { ...snapshot, saleAmount: sale, totalDue, manual: { saleAmount: sale, reason: input.reason, at: now.toISOString() } } as unknown as Prisma.InputJsonValue,
    },
  });
  await refreshMoneyStatus(tx, booking.id);
  await audit(tx, actor, "booking.change_prices", { type: "Booking", id: booking.id }, {
    from: { saleAmount: booking.saleAmount }, to: { saleAmount: sale }, reason: input.reason,
  });
  await notifyCustomer(tx, {
    customerId: booking.customerId, bookingId: booking.id, template: Template.BOOKING_PRICES_CHANGED, eventKey: randomUUID(),
    payload: { number: booking.number, saleAmount: sale },
  });
  return { changed: true, saleAmount: sale, rentAmount: 0, depositAmount: 0, prepaymentAmount: 0, totalDue, rentDiff: diff };
}

export const changeItemsInput = z.object({
  bookingId: z.uuid(),
  items: bookingLinesSchema,
  reason: z.string().max(500).optional(),
});

/**
 * Replaces the booking composition before hand-over. Previously assigned units are preferred;
 * the whole change is atomic. Rent and deposit are re-priced at current prices.
 */
export async function changeBookingItems(actor: Actor, raw: z.input<typeof changeItemsInput>, opts: { now?: Date } = {}) {
  const input = parseInput(changeItemsInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.change_items");
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const settings = await getSettings(db);
  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      include: { items: { where: { isActive: true }, include: { units: { where: { isActive: true } } } } },
    });
    if (booking.kind === "SALE") throw new DomainError("INVALID_TRANSITION", "The items of a purchase cannot be changed; cancel it and order again");
    if (!PRE_HANDOVER.includes(booking.status)) {
      throw new DomainError("INVALID_TRANSITION", `Items cannot be changed in status ${booking.status}`);
    }
    const period = periodOfBooking(booking);
    const rules = requireBookingRules(settings, booking.deliveryMethod);
    const lines = await loadLines(tx, input.items, { publishedOnly: false });
    const days = validateRentalTerms(lines, period, rules, new Date(0));
    const oldSlots = booking.items.flatMap((i) => i.units);
    await releaseAllocations(tx, { bookingItemUnitId: { in: oldSlots.map((s) => s.id) } }, "items_changed", now);
    await tx.bookingItemUnit.updateMany({ where: { id: { in: oldSlots.map((s) => s.id) } }, data: { isActive: false } });
    await tx.bookingItem.updateMany({ where: { id: { in: booking.items.map((i) => i.id) } }, data: { isActive: false } });

    const unavailable: UnavailableLine[] = [];
    const picked = [];
    for (const line of lines) {
      const occ = computeOccupancy(period, rules, line.variant.product);
      const units = await pickUnits(tx, {
        variantId: line.variant.id, quantity: line.quantity, occ, isInflatable: line.variant.product.isInflatable,
        preferUnitIds: oldSlots.map((s) => s.unitId),
      });
      if (units.length < line.quantity) {
        unavailable.push({ variantId: line.variant.id, productId: line.variant.productId, requested: line.quantity, available: units.length });
      }
      picked.push({ line, occ, units });
    }
    if (unavailable.length) throw new DomainError("UNAVAILABLE", "Some items are not available", { lines: unavailable });

    const prices = picked.flatMap((p) =>
      p.units.map((u) => ({ ...resolveUnitPrice(p.line.variant.product, p.line.variant, u), quantityGroup: quantityGroupOf(p.line.variant.product) })),
    );
    const quote: Quote = buildQuote({ days, units: prices, rental: settings.rental, deliveryAmount: booking.deliveryAmount });
    let k = 0;
    for (const [i, p] of picked.entries()) {
      const unitsWithPrice = p.units.map((u) => ({ u, price: quote.units[k++]! }));
      const item = await tx.bookingItem.create({
        data: {
          bookingId: booking.id, productId: p.line.variant.productId, variantId: p.line.variant.id, quantity: p.line.quantity,
          rentAmount: unitsWithPrice.reduce((s, x) => s + x.price.rent, 0),
          depositAmount: unitsWithPrice.reduce((s, x) => s + x.price.deposit, 0), sortOrder: i,
        },
      });
      for (const { u, price } of unitsWithPrice) {
        const slot = await tx.bookingItemUnit.create({
          data: { bookingItemId: item.id, unitId: u.id, dayPrice: price.dayPrice, extraDayPrice: price.extraDayPrice, rentAmount: price.rent, depositAmount: price.deposit },
        });
        await createBookingAllocation(tx, { unitId: u.id, bookingItemUnitId: slot.id, occ: p.occ, createdById: actorId(actor) });
      }
    }
    const diff = quote.rentAmount - booking.rentAmount;
    if (diff !== 0) {
      await postEntry(tx, actor, { bookingId: booking.id, type: "CHARGE_ADJUSTMENT", amount: diff, reason: "items_changed", occurredAt: now });
    }
    const totalDue = quote.rentAmount + booking.feesAmount + (booking.deliveryAmount ?? 0) + quote.depositAmount;
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        rentAmount: quote.rentAmount, discountAmount: quote.discountAmount, depositAmount: quote.depositAmount, totalDue, billableDays: days,
        prepaymentAmount: Math.min(quote.prepaymentAmount, totalDue),
        // Keep the snapshot current (quantity tables for a later date change, D-060).
        pricingSnapshot: { ...quote, fees: (booking.pricingSnapshot as { fees?: unknown })?.fees ?? [], totalDue } as unknown as Prisma.InputJsonValue,
      },
    });
    await refreshMoneyStatus(tx, booking.id);
    await audit(tx, actor, "booking.change_items", { type: "Booking", id: booking.id }, { items: input.items, rentDiff: diff });
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.BOOKING_ITEMS_CHANGED, eventKey: randomUUID(),
      payload: { number: booking.number, rentAmount: quote.rentAmount, depositAmount: quote.depositAmount },
    });
    return { rentAmount: quote.rentAmount, depositAmount: quote.depositAmount, rentDiff: diff };
  });
}

export const reassignInput = z.object({ bookingItemUnitId: z.uuid(), targetUnitId: z.uuid().optional() });

/** Assigns another physical unit to a booked slot (SPEC §15 «Переназначить экземпляр»). */
export async function reassignUnit(actor: Actor, raw: z.input<typeof reassignInput>, opts: { now?: Date } = {}) {
  const input = parseInput(reassignInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.reassign_unit");
  const now = opts.now ?? new Date();
  return withTransaction(async (tx) => {
    const slot = await tx.bookingItemUnit.findUnique({
      where: { id: input.bookingItemUnitId }, select: { bookingItem: { select: { bookingId: true } } },
    });
    if (!slot) throw new DomainError("NOT_FOUND", "Booked unit slot not found");
    await lockBooking(tx, slot.bookingItem.bookingId);
    const unitId = await moveSlotToAnotherUnit(tx, {
      bookingItemUnitId: input.bookingItemUnitId, targetUnitId: input.targetUnitId, actor, reason: "manual_reassign", now,
    });
    if (!unitId) throw new DomainError("UNAVAILABLE", "No other free unit for this period");
    return { unitId };
  });
}
