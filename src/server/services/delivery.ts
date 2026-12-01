import { z } from "zod";
import { withTransaction } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { lockBooking } from "./ledger";
import { notifyCustomer, Template } from "./notifications";
import { randomUUID } from "node:crypto";
import { parseInput } from "@/server/validation";

/**
 * Nova Poshta waybills (TTN) entered manually (SPEC §12). Creating waybills through the
 * Nova Poshta API is stage 7 (NovaPoshtaService) — nothing here imitates it.
 */
export const addWaybillInput = z.object({
  bookingId: z.uuid(),
  direction: z.enum(["OUTBOUND", "RETURN"]),
  // TODO(stage 7): confirm the exact TTN format in the official Nova Poshta API docs.
  number: z.string().trim().regex(/^\d{10,20}$/, "Waybill number: 10–20 digits"),
  idempotencyKey: z.string().min(8).max(100).optional(),
});

/**
 * Idempotent: the same number for the same direction returns the existing record; a different
 * number replaces the active one (the old stays in history, inactive).
 */
export async function addWaybill(actor: Actor, raw: z.input<typeof addWaybillInput>) {
  const input = parseInput(addWaybillInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.waybill_add");
  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const delivery = await tx.delivery.findUnique({
      where: { bookingId: input.bookingId },
      include: { waybills: { where: { direction: input.direction } } },
    });
    if (!delivery) throw new DomainError("NOT_FOUND", "Delivery not found");
    if (delivery.method !== "NOVA_POSHTA") {
      throw new DomainError("NOT_ALLOWED_FOR_METHOD", "Pickup bookings do not use waybills");
    }
    const same = delivery.waybills.find((w) => w.number === input.number);
    if (same) {
      if (!same.isActive) {
        await tx.novaPoshtaWaybill.updateMany({ where: { deliveryId: delivery.id, direction: input.direction, isActive: true }, data: { isActive: false } });
        await tx.novaPoshtaWaybill.update({ where: { id: same.id }, data: { isActive: true } });
      }
      return { waybillId: same.id, created: false };
    }
    await tx.novaPoshtaWaybill.updateMany({
      where: { deliveryId: delivery.id, direction: input.direction, isActive: true },
      data: { isActive: false },
    });
    const waybill = await tx.novaPoshtaWaybill.create({
      data: {
        deliveryId: delivery.id, direction: input.direction, number: input.number, source: "MANUAL",
        idempotencyKey: input.idempotencyKey ?? null, createdById: actorId(actor),
      },
    });
    await audit(tx, actor, "delivery.waybill_add", { type: "Booking", id: input.bookingId }, {
      direction: input.direction, number: input.number,
    });
    return { waybillId: waybill.id, created: true };
  });
}

export const setParcelDetailsInput = z.object({
  bookingId: z.uuid(),
  /** Grams: 10 g … 1 000 kg. */
  weightG: z.int().min(10).max(1_000_000),
  seats: z.int().min(1).max(100),
});

/**
 * Weight and number of seats of the Nova Poshta parcel (D-072, owner 01.12.2026: «вводить при упаковке»):
 * whoever packs the order types them in the panel; they go into the waybill. Setting the same values again
 * changes nothing.
 */
export async function setParcelDetails(actor: Actor, raw: z.input<typeof setParcelDetailsInput>) {
  const input = parseInput(setParcelDetailsInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.parcel");
  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const delivery = await tx.delivery.findUnique({ where: { bookingId: input.bookingId } });
    if (!delivery) throw new DomainError("NOT_FOUND", "Delivery not found");
    if (delivery.method !== "NOVA_POSHTA") throw new DomainError("NOT_ALLOWED_FOR_METHOD", "Only Nova Poshta parcels have weight and seats");
    if (delivery.parcelWeightG === input.weightG && delivery.parcelSeats === input.seats) return { changed: false };
    await tx.delivery.update({ where: { id: delivery.id }, data: { parcelWeightG: input.weightG, parcelSeats: input.seats } });
    await audit(tx, actor, "delivery.parcel", { type: "Booking", id: input.bookingId }, {
      weightG: input.weightG, seats: input.seats, before: { weightG: delivery.parcelWeightG, seats: delivery.parcelSeats },
    });
    return { changed: true };
  });
}

export const updatePickupDetailsInput = z.object({
  bookingId: z.uuid(),
  address: z.string().trim().min(3).max(300),
  instructions: z.string().trim().max(1000).nullable().optional(),
});

/** The pickup address changes from time to time (D-038): staff updates it in a booking and the customer is notified. */
export async function updatePickupDetails(actor: Actor, raw: z.input<typeof updatePickupDetailsInput>) {
  const input = parseInput(updatePickupDetailsInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.pickup_update");
  return withTransaction(async (tx) => {
    const booking = await lockBooking(tx, input.bookingId);
    const delivery = await tx.delivery.findUnique({ where: { bookingId: input.bookingId } });
    if (!delivery) throw new DomainError("NOT_FOUND", "Delivery not found");
    if (delivery.method !== "PICKUP") throw new DomainError("NOT_ALLOWED_FOR_METHOD", "Not a pickup booking");
    await tx.delivery.update({
      where: { bookingId: input.bookingId },
      data: {
        pickupAddress: input.address,
        ...(input.instructions !== undefined ? { pickupInstructions: input.instructions } : {}),
      },
    });
    await audit(tx, actor, "delivery.pickup_update", { type: "Booking", id: input.bookingId }, {
      from: delivery.pickupAddress, to: input.address,
    });
    await notifyCustomer(tx, {
      customerId: booking.customerId, bookingId: booking.id, template: Template.PICKUP_DETAILS_CHANGED, eventKey: randomUUID(),
      payload: { number: booking.number, address: input.address },
    });
  });
}
