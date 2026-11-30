import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { localDateToDb } from "@/lib/dates";
import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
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

    // Booking-time prices: the slot prices and the quantity tables from the price snapshot (D-060).
    const snapshotGroups = snapshotQuantityGroups(booking.pricingSnapshot);
    const unitPrices: UnitPrice[] = slots.map(({ slot, item }) => {
      const tiers = item.product.categoryId ? snapshotGroups.get(item.product.categoryId) : undefined;
      return {
        dayPrice: slot.dayPrice, extraDayPrice: slot.extraDayPrice, deposit: slot.depositAmount,
        quantityGroup: tiers && item.product.categoryId ? { key: item.product.categoryId, tiers } : null,
      };
    });
    const quote = buildQuote({ days, units: unitPrices, rental: settings.rental, deliveryAmount: booking.deliveryAmount });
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
        pricingSnapshot: { ...quote, fees: (booking.pricingSnapshot as { fees?: unknown })?.fees ?? [], totalDue } as unknown as Prisma.InputJsonValue,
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
