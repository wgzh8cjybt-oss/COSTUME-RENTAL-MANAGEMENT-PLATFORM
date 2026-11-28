import type { BookingStatus } from "@/generated/prisma/enums";
import type { Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { DomainError } from "@/server/errors";
import {
  createBookingAllocation,
  findBookingAllocationsInWindow,
  hasOverlap,
  lockUnit,
  pickUnits,
  releaseAllocations,
  unitBlockReason,
  type Occupancy,
} from "../availability";
import { audit } from "../audit";
import { notifyStaff, Template } from "../notifications";
import { setUnitState } from "../unit-state";
import { PRE_HANDOVER, PREPARED } from "./status";

/**
 * Moves one booked unit slot (BookingItemUnit) to another physical unit of the same
 * variant for the same occupancy. Returns the new unit id, or null when none is free.
 */
export async function moveSlotToAnotherUnit(
  tx: Tx,
  input: {
    bookingItemUnitId: string;
    targetUnitId?: string;
    excludeUnitIds?: string[];
    actor: Actor;
    reason: string;
    now: Date;
  },
): Promise<string | null> {
  const slot = await tx.bookingItemUnit.findUnique({
    where: { id: input.bookingItemUnitId },
    include: {
      allocations: { where: { active: true } },
      bookingItem: { include: { product: true, booking: { select: { id: true, status: true, number: true } } } },
    },
  });
  if (!slot || !slot.isActive) throw new DomainError("NOT_FOUND", "Booked unit slot not found");
  const allocation = slot.allocations[0];
  if (!allocation) throw new DomainError("CONFLICT", "Booked unit slot has no active allocation");
  const status = slot.bookingItem.booking.status;
  if (![...PRE_HANDOVER, ...PREPARED].includes(status)) {
    throw new DomainError("INVALID_TRANSITION", `Units cannot be reassigned in status ${status}`);
  }
  const occ: Occupancy = { startsAt: allocation.startsAt, endsAt: allocation.endsAt };
  const isInflatable = slot.bookingItem.product.isInflatable;
  const prepared = PREPARED.includes(status as BookingStatus);

  let newUnitId: string | null = null;
  if (input.targetUnitId) {
    if (input.targetUnitId === slot.unitId) return slot.unitId;
    const target = await lockUnit(tx, input.targetUnitId);
    if (!target) throw new DomainError("NOT_FOUND", "Target unit not found");
    if (target.variantId !== slot.bookingItem.variantId) {
      throw new DomainError("VALIDATION", "Target unit belongs to another size/variant");
    }
    const reason = unitBlockReason(target, occ.startsAt, isInflatable);
    if (reason) throw new DomainError("UNAVAILABLE", "Target unit is not available", { reason });
    if (prepared && target.state !== "AVAILABLE") {
      throw new DomainError("UNIT_NOT_READY", "Target unit is not ready", { state: target.state });
    }
    if (await hasOverlap(tx, target.id, occ)) {
      throw new DomainError("UNAVAILABLE", "Target unit is booked for these dates");
    }
    newUnitId = target.id;
  } else {
    const [picked] = await pickUnits(tx, {
      variantId: slot.bookingItem.variantId,
      quantity: 1,
      occ,
      isInflatable,
      excludeUnitIds: [slot.unitId, ...(input.excludeUnitIds ?? [])],
      requireState: prepared ? "AVAILABLE" : undefined,
    });
    newUnitId = picked?.id ?? null;
  }
  if (!newUnitId) return null;

  await releaseAllocations(tx, { id: allocation.id }, input.reason, input.now);
  await createBookingAllocation(tx, {
    unitId: newUnitId,
    bookingItemUnitId: slot.id,
    occ,
    createdById: actorId(input.actor),
  });
  await tx.bookingItemUnit.update({ where: { id: slot.id }, data: { unitId: newUnitId } });
  if (prepared) {
    const old = await tx.costumeUnit.findUnique({ where: { id: slot.unitId }, select: { state: true } });
    if (old?.state === "RESERVED") await setUnitState(tx, slot.unitId, "AVAILABLE", input.actor, { reason: input.reason });
    await setUnitState(tx, newUnitId, "RESERVED", input.actor, { reason: input.reason });
  }
  await audit(tx, input.actor, "booking.unit_reassigned", { type: "Booking", id: slot.bookingItem.booking.id }, {
    bookingItemUnitId: slot.id, fromUnitId: slot.unitId, toUnitId: newUnitId, reason: input.reason,
  });
  return newUnitId;
}

export type RelocationResult = {
  reassigned: Array<{ bookingId: string; bookingItemUnitId: string; toUnitId: string }>;
  unresolved: Array<{ bookingId: string; bookingNumber: string; bookingItemUnitId: string }>;
};

/**
 * A unit became unusable for `window` (maintenance, damage, retirement, failed tech check):
 * future bookings on it are moved to other free units; the rest is reported to staff.
 */
export async function relocateConflictingBookings(
  tx: Tx,
  input: { unitId: string; window: Occupancy; actor: Actor; reason: string; now: Date },
): Promise<RelocationResult> {
  const result: RelocationResult = { reassigned: [], unresolved: [] };
  const allocations = await findBookingAllocationsInWindow(tx, input.unitId, input.window);
  for (const a of allocations) {
    const slot = await tx.bookingItemUnit.findUnique({
      where: { id: a.bookingItemUnitId },
      select: { bookingItem: { select: { booking: { select: { id: true, number: true, status: true } } } } },
    });
    const booking = slot?.bookingItem.booking;
    if (!booking) continue;
    if (![...PRE_HANDOVER, ...PREPARED].includes(booking.status)) continue; // unit is with the customer
    const toUnitId = await moveSlotToAnotherUnit(tx, {
      bookingItemUnitId: a.bookingItemUnitId,
      excludeUnitIds: [input.unitId],
      actor: input.actor,
      reason: input.reason,
      now: input.now,
    });
    if (toUnitId) {
      result.reassigned.push({ bookingId: booking.id, bookingItemUnitId: a.bookingItemUnitId, toUnitId });
    } else {
      result.unresolved.push({ bookingId: booking.id, bookingNumber: booking.number, bookingItemUnitId: a.bookingItemUnitId });
      await notifyStaff(tx, {
        bookingId: booking.id,
        template: Template.ADMIN_UNIT_CONFLICT,
        eventKey: `${a.id}:${input.reason}`,
        payload: { number: booking.number, unitId: input.unitId, reason: input.reason },
      });
    }
  }
  return result;
}
