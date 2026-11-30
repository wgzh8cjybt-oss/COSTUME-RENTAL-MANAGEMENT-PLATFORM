import { z } from "zod";
import type { BookingStatus } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import { withTransaction, type Tx } from "@/server/db/tx";
import { actorId, SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { lockUnit, releaseAllocations } from "../availability";
import { audit } from "../audit";
import { computeBalances, lockBooking, postEntry, refreshMoneyStatus } from "../ledger";
import { notifyCustomer, notifyStaff, Template, type TemplateKey } from "../notifications";
import { computeOverduePenalty, lateDaysBetween } from "../pricing";
import { getSettings } from "../settings";
import { setUnitState } from "../unit-state";
import { assertTransition, PRE_HANDOVER } from "./status";
import { parseInput } from "@/server/validation";

async function loadForTransition(tx: Tx, bookingId: string) {
  await lockBooking(tx, bookingId);
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: {
      items: { where: { isActive: true }, include: { units: { where: { isActive: true } } } },
      delivery: { include: { waybills: { where: { isActive: true } } } },
    },
  });
  const slots = booking.items.flatMap((i) => i.units);
  return { booking, slots, unitIds: slots.map((s) => s.unitId) };
}
type Loaded = Awaited<ReturnType<typeof loadForTransition>>;

async function recordStatus(
  tx: Tx,
  booking: { id: string; status: BookingStatus },
  to: BookingStatus,
  actor: Actor,
  meta: { reason?: string; comment?: string },
) {
  const history = await tx.bookingStatusHistory.create({
    data: {
      bookingId: booking.id, fromStatus: booking.status, toStatus: to,
      actorType: actor.type, actorId: actorId(actor), reason: meta.reason, comment: meta.comment,
    },
  });
  return history.id;
}

/** Overdue penalty per settings, charged once when the costume is handed back late. */
async function applyOverduePenalty(tx: Tx, loaded: Loaded, handbackAt: Date, actor: Actor) {
  const { booking, slots } = loaded;
  if (!booking.returnDeadline) return null; // a purchase never comes back (D-066)
  const lateDays = lateDaysBetween(booking.returnDeadline, handbackAt);
  if (lateDays <= 0) return null;
  const already = await tx.ledgerEntry.findFirst({
    where: { bookingId: booking.id, type: "PENALTY_CHARGE", reason: "overdue_auto" },
  });
  if (already) return null;
  const settings = await getSettings(tx);
  const amount = computeOverduePenalty(settings.rental.overduePenalty, lateDays, slots.map((s) => s.dayPrice));
  if (amount === null) return null; // no penalty rule configured: staff may add one manually
  const entry = await postEntry(tx, actor, {
    bookingId: booking.id, type: "PENALTY_CHARGE", amount, reason: "overdue_auto", comment: `${lateDays} day(s) late`,
    occurredAt: handbackAt,
  });
  return { entryId: entry.id, amount, lateDays };
}

async function notifyStatus(tx: Tx, loaded: Loaded, template: TemplateKey, eventKey: string) {
  await notifyCustomer(tx, {
    customerId: loaded.booking.customerId, bookingId: loaded.booking.id, template, eventKey,
    payload: { number: loaded.booking.number, status: template },
  });
}

/** Units must be physically ready before preparation starts (cannot re-issue a unit — SPEC §5). */
async function reserveUnitsForPreparation(tx: Tx, loaded: Loaded, actor: Actor) {
  const notReady: Array<{ unitId: string; state: string }> = [];
  for (const unitId of [...loaded.unitIds].sort()) {
    const unit = await lockUnit(tx, unitId);
    if (!unit || unit.state !== "AVAILABLE") notReady.push({ unitId, state: unit?.state ?? "MISSING" });
  }
  if (notReady.length) {
    throw new DomainError("UNIT_NOT_READY", "Some units are not ready; reassign them first", { units: notReady });
  }
  for (const unitId of loaded.unitIds) {
    await setUnitState(tx, unitId, "RESERVED", actor, { reason: `booking:${loaded.booking.number}` });
  }
}

async function setUnits(tx: Tx, loaded: Loaded, to: "RENTED" | "AWAITING_INSPECTION" | "SOLD", actor: Actor) {
  for (const unitId of loaded.unitIds) {
    await setUnitState(tx, unitId, to, actor, { reason: `booking:${loaded.booking.number}` });
  }
}

export const transitionInput = z.object({
  bookingId: z.uuid(),
  to: z.enum([
    "RESERVED", "AWAITING_PAYMENT", "PREPARING", "READY_TO_SHIP", "SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER",
    "RENTAL_ACTIVE", "RETURN_EXPECTED", "RETURN_SHIPPED", "RETURNED", "INSPECTION", "COMPLETED", "OVERDUE",
  ]),
  reason: z.string().max(500).optional(),
  comment: z.string().max(1000).optional(),
  /** When the event actually happened (e.g. return time); defaults to now. */
  at: z.date().optional(),
});

/**
 * Moves a booking along the status machine with its side effects (unit states, delivery,
 * penalties, notifications). Cancellation has its own function.
 */
export async function transitionBooking(
  actor: Actor,
  raw: z.input<typeof transitionInput>,
  opts: { now?: Date } = {},
) {
  const input = parseInput(transitionInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, `booking.status.${input.to}`);
  const now = opts.now ?? new Date();
  const at = input.at ?? now;
  return withTransaction((tx) => transitionInTx(tx, actor, { ...input, at }));
}

export async function transitionInTx(
  tx: Tx,
  actor: Actor,
  input: z.infer<typeof transitionInput> & { at: Date },
) {
  const loaded = await loadForTransition(tx, input.bookingId);
  const { booking } = loaded;
  const to = input.to as BookingStatus;
  assertTransition(booking.status, to, booking.deliveryMethod, booking.kind);
  const sale = booking.kind === "SALE";
  const data: Record<string, unknown> = { status: to };
  let template: TemplateKey | null = null;
  let penalty: Awaited<ReturnType<typeof applyOverduePenalty>> = null;

  switch (to) {
    case "AWAITING_PAYMENT":
      template = Template.PAYMENT_AWAITED;
      break;
    case "PREPARING":
      await reserveUnitsForPreparation(tx, loaded, actor);
      break;
    case "SHIPPED_TO_CUSTOMER": {
      const outbound = loaded.booking.delivery?.waybills.find((w) => w.direction === "OUTBOUND");
      if (!outbound) throw new DomainError("WAYBILL_REQUIRED", "Add the outbound waybill (TTN) first");
      // A sold unit stays set aside (RESERVED) on the way; it becomes SOLD when the purchase is completed.
      if (!sale) await setUnits(tx, loaded, "RENTED", actor);
      await tx.delivery.update({ where: { bookingId: booking.id }, data: { status: "SHIPPED", shippedAt: input.at } });
      template = Template.SHIPPED;
      break;
    }
    case "DELIVERED_TO_CUSTOMER":
      await tx.delivery.update({ where: { bookingId: booking.id }, data: { status: "DELIVERED", deliveredAt: input.at } });
      data.handedOverAt = input.at;
      template = Template.DELIVERED;
      break;
    case "RENTAL_ACTIVE":
      if (booking.status === "READY_TO_SHIP") {
        // Pickup hand-over.
        await setUnits(tx, loaded, "RENTED", actor);
        await tx.delivery.update({ where: { bookingId: booking.id }, data: { status: "HANDED_OVER", handedOverAt: input.at } });
        data.handedOverAt = input.at;
      }
      break;
    case "RETURN_EXPECTED":
      template = Template.RETURN_EXPECTED;
      break;
    case "RETURN_SHIPPED": {
      const back = loaded.booking.delivery?.waybills.find((w) => w.direction === "RETURN");
      if (!back) throw new DomainError("WAYBILL_REQUIRED", "Add the return waybill (TTN) first");
      await tx.delivery.update({ where: { bookingId: booking.id }, data: { returnStatus: "SHIPPED", returnShippedAt: input.at } });
      penalty = await applyOverduePenalty(tx, loaded, input.at, actor);
      break;
    }
    case "RETURNED": {
      await setUnits(tx, loaded, "AWAITING_INSPECTION", actor);
      await tx.delivery.update({ where: { bookingId: booking.id }, data: { returnStatus: "RECEIVED", returnReceivedAt: input.at } });
      data.returnedAt = input.at;
      const handback = loaded.booking.delivery?.returnShippedAt ?? input.at;
      penalty = await applyOverduePenalty(tx, loaded, handback, actor);
      template = Template.RETURN_RECEIVED;
      break;
    }
    case "COMPLETED": {
      if (sale) {
        // Purchase handed over (pickup) or delivered (Nova Poshta): the units leave the stock for good (D-066).
        await setUnits(tx, loaded, "SOLD", actor);
        await tx.delivery.update({
          where: { bookingId: booking.id },
          data: booking.deliveryMethod === "PICKUP"
            ? { status: "HANDED_OVER", handedOverAt: input.at }
            : { status: "DELIVERED", deliveredAt: input.at },
        });
        data.handedOverAt = input.at;
        data.completedAt = input.at;
        template = Template.SALE_COMPLETED;
        break;
      }
      const inspected = await tx.returnInspection.count({ where: { bookingId: booking.id, unitId: { in: loaded.unitIds } } });
      if (inspected < loaded.unitIds.length) {
        throw new DomainError("INSPECTION_INCOMPLETE", "Not all units are inspected", { inspected, total: loaded.unitIds.length });
      }
      data.completedAt = input.at;
      break;
    }
    case "OVERDUE":
      template = Template.OVERDUE;
      break;
    default:
      break;
  }

  await tx.booking.update({ where: { id: booking.id }, data });
  const historyId = await recordStatus(tx, booking, to, actor, { reason: input.reason, comment: input.comment });
  if (penalty) await refreshMoneyStatus(tx, booking.id);
  await audit(tx, actor, "booking.status", { type: "Booking", id: booking.id }, {
    from: booking.status, to, penalty: penalty?.amount ?? null,
  });
  if (template) await notifyStatus(tx, loaded, template, historyId);
  return { status: to, penalty };
}

const CUSTOMER_CANCELLABLE: readonly BookingStatus[] = PRE_HANDOVER;

export const cancelInput = z.object({ bookingId: z.uuid(), reason: z.string().min(2).max(500) });

/**
 * Cancels a booking: releases units, reverses outstanding charges (payments stay in the
 * journal; refunds are separate finance operations). Customers may cancel only before
 * preparation (D-027); staff per the transition table.
 */
export async function cancelBooking(actor: Actor, raw: z.input<typeof cancelInput>, opts: { now?: Date } = {}) {
  const input = parseInput(cancelInput, raw);
  const now = opts.now ?? new Date();
  if (actor.type === "STAFF") await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.cancel");
  return withTransaction(async (tx) => {
    const loaded = await loadForTransition(tx, input.bookingId);
    if (actor.type === "CUSTOMER") {
      if (loaded.booking.customerId !== actor.customerId) throw new DomainError("NOT_FOUND", "Booking not found");
      if (!CUSTOMER_CANCELLABLE.includes(loaded.booking.status)) {
        throw new DomainError("INVALID_TRANSITION", "The booking can no longer be cancelled online; contact us");
      }
    }
    return cancelInTx(tx, actor, loaded, input.reason, now, Template.BOOKING_CANCELLED);
  });
}

async function cancelInTx(tx: Tx, actor: Actor, loaded: Loaded, reason: string, now: Date, template: TemplateKey) {
  const { booking } = loaded;
  assertTransition(booking.status, "CANCELLED", booking.deliveryMethod, booking.kind);
  const slotIds = loaded.slots.map((s) => s.id);
  await releaseAllocations(tx, { bookingItemUnitId: { in: slotIds } }, `booking_cancelled:${reason}`, now);
  for (const unitId of loaded.unitIds) {
    const unit = await tx.costumeUnit.findUnique({ where: { id: unitId }, select: { state: true } });
    if (unit?.state === "RESERVED") await setUnitState(tx, unitId, "AVAILABLE", actor, { reason: "booking_cancelled" });
  }
  const balances = computeBalances(
    await tx.ledgerEntry.findMany({
      where: { bookingId: booking.id },
      select: { id: true, type: true, amount: true, reversesEntryId: true },
    }),
  );
  if (balances.charged !== 0) {
    await postEntry(tx, actor, {
      bookingId: booking.id, type: "CHARGE_ADJUSTMENT", amount: -balances.charged, reason: "booking_cancelled", occurredAt: now,
    });
  }
  await tx.booking.update({
    where: { id: booking.id },
    data: { status: "CANCELLED", cancelledAt: now, cancelReason: reason, holdExpiresAt: null },
  });
  const historyId = await recordStatus(tx, booking, "CANCELLED", actor, { reason });
  await refreshMoneyStatus(tx, booking.id);
  await audit(tx, actor, "booking.cancel", { type: "Booking", id: booking.id }, { reason });
  await notifyStatus(tx, loaded, template, historyId);
  await notifyStaff(tx, {
    bookingId: booking.id, template: Template.ADMIN_BOOKING_CANCELLED, eventKey: historyId,
    payload: { number: booking.number, reason, kind: booking.kind },
  });
  return { status: "CANCELLED" as const, refundDue: balances.netPaid };
}

/**
 * Prepayment policy: releases unpaid bookings whose hold expired (SPEC §7). Each booking is
 * re-checked under its row lock, so a payment recorded at the same moment wins.
 */
export async function expireUnpaidHolds(opts: { now?: Date } = {}): Promise<string[]> {
  const now = opts.now ?? new Date();
  const due = await getPrisma().booking.findMany({
    where: { holdExpiresAt: { lte: now }, status: { in: [...PRE_HANDOVER] }, paymentStatus: "UNPAID" },
    select: { id: true },
  });
  const expired: string[] = [];
  for (const { id } of due) {
    const done = await withTransaction(async (tx) => {
      const loaded = await loadForTransition(tx, id);
      const b = loaded.booking;
      if (!b.holdExpiresAt || b.holdExpiresAt > now || b.paymentStatus !== "UNPAID" || !PRE_HANDOVER.includes(b.status)) {
        return false;
      }
      await cancelInTx(tx, SYSTEM_ACTOR, loaded, "hold_expired", now, Template.HOLD_EXPIRED);
      return true;
    });
    if (done) expired.push(id);
  }
  return expired;
}

/** Marks rentals whose return deadline has passed as OVERDUE (once). */
export async function markOverdueBookings(opts: { now?: Date } = {}): Promise<string[]> {
  const now = opts.now ?? new Date();
  const due = await getPrisma().booking.findMany({
    where: { returnDeadline: { lt: now }, status: { in: ["DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED"] } },
    select: { id: true },
  });
  const marked: string[] = [];
  for (const { id } of due) {
    const done = await withTransaction(async (tx) => {
      const b = await tx.booking.findUniqueOrThrow({ where: { id }, select: { status: true, returnDeadline: true } });
      if (!b.returnDeadline || b.returnDeadline >= now || !["DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED"].includes(b.status)) {
        return false;
      }
      await transitionInTx(tx, SYSTEM_ACTOR, { bookingId: id, to: "OVERDUE", reason: "deadline_passed", at: now });
      return true;
    });
    if (done) marked.push(id);
  }
  return marked;
}
