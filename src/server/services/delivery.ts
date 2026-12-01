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
import { isLocalDate, kyivDateOf, localDateToDb } from "@/lib/dates";
import { normalizeUaPhone } from "@/lib/phone";
import { getSettings } from "./settings";
import { waybillDefaults } from "./waybill-draft";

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

export const waybillCardInput = z.object({
  bookingId: z.uuid(),
  recipientName: z.string().trim().min(3).max(120),
  recipientPhone: z.string().trim().min(9).max(30),
  city: z.string().trim().min(2).max(80),
  warehouse: z.string().trim().min(1).max(200),
  /** Empty = «Карнавальний костюм(и)» from the order. */
  description: z.string().trim().max(120).nullable().optional(),
  /** Kopecks; null = the deposit (rental) or the price (purchase). */
  declaredValue: z.int().min(100).max(100_000_000).nullable().optional(),
  /** Null = the owner's setting. */
  payer: z.enum(["RECIPIENT", "SENDER"]).nullable().optional(),
  /** YYYY-MM-DD; null = the rental start minus days in transit. */
  sendDate: z.string().refine(isLocalDate, "YYYY-MM-DD").nullable().optional(),
  weightG: z.int().min(10).max(1_000_000).nullable().optional(),
  seats: z.int().min(1).max(100).nullable().optional(),
  /** Chosen from the Nova Poshta list (D-078); without them a typed city / branch has no reference. */
  cityRef: z.string().trim().min(8).max(64).nullable().optional(),
  warehouseRef: z.string().trim().min(8).max(64).nullable().optional(),
  /** Cash on delivery, kopecks (D-078): null = none; left out = unchanged. */
  codAmount: z.int().min(100).max(100_000_000).nullable().optional(),
});

/**
 * The TTN card of an order (D-074, owner 01.12.2026): staff check and complete what the customer typed at
 * checkout («Ваші дані») and the parcel details; everything saved here is what the TTN gets — copied into
 * the Nova Poshta app now, sent through the API once the key is connected. Only open Nova Poshta orders.
 * A value equal to what the order and the settings give is stored as «not typed», so it keeps following
 * the order. Recipient changes are the order's delivery data (one source); every change is audited.
 */
export async function saveWaybillCard(actor: Actor, raw: z.input<typeof waybillCardInput>, opts: { now?: Date } = {}) {
  const input = parseInput(waybillCardInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.waybill_card");
  const phone = normalizeUaPhone(input.recipientPhone);
  if (!phone) throw new DomainError("VALIDATION", "Recipient phone must be a Ukrainian number", { field: "recipientPhone" });
  if (input.sendDate && input.sendDate < kyivDateOf(opts.now ?? new Date())) {
    throw new DomainError("VALIDATION", "The send date is in the past", { field: "sendDate" });
  }
  const settings = await getSettings();
  return withTransaction(async (tx) => {
    const booking = await lockBooking(tx, input.bookingId);
    if (booking.status === "CANCELLED" || booking.status === "COMPLETED") throw new DomainError("CONFLICT", "The order is closed");
    const full = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      select: { kind: true, startDate: true, depositAmount: true, saleAmount: true, items: { where: { isActive: true }, select: { quantity: true } } },
    });
    const delivery = await tx.delivery.findUnique({ where: { bookingId: input.bookingId } });
    if (!delivery) throw new DomainError("NOT_FOUND", "Delivery not found");
    if (delivery.method !== "NOVA_POSHTA") throw new DomainError("NOT_ALLOWED_FOR_METHOD", "Only Nova Poshta orders have a TTN card");
    const def = waybillDefaults(full, settings.novaPoshta);
    const typed = <T>(value: T | null | undefined, fallback: T | null): T | null =>
      value === undefined || value === null || value === "" || value === fallback ? null : value;
    const next = {
      recipientName: input.recipientName,
      recipientPhone: phone,
      city: input.city,
      warehouse: input.warehouse,
      waybillDescription: typed(input.description, def.description),
      waybillDeclaredValue: typed(input.declaredValue, def.declaredValue),
      waybillPayer: typed(input.payer, def.payer),
      waybillSendDate: typed(input.sendDate, def.sendDate),
      parcelWeightG: input.weightG === undefined ? delivery.parcelWeightG : input.weightG,
      parcelSeats: input.seats === undefined ? delivery.parcelSeats : input.seats,
      codAmount: input.codAmount === undefined ? delivery.codAmount : input.codAmount,
      // A reference comes with the city / branch picked from the Nova Poshta list; a typed one has none.
      cityRef: input.cityRef !== undefined ? input.cityRef : input.city !== delivery.city ? null : delivery.cityRef,
      warehouseRef:
        input.warehouseRef !== undefined
          ? input.warehouseRef
          : input.city !== delivery.city || input.warehouse !== delivery.warehouse ? null : delivery.warehouseRef,
    };
    const before = {
      recipientName: delivery.recipientName, recipientPhone: delivery.recipientPhone, city: delivery.city, warehouse: delivery.warehouse,
      waybillDescription: delivery.waybillDescription, waybillDeclaredValue: delivery.waybillDeclaredValue, waybillPayer: delivery.waybillPayer,
      waybillSendDate: delivery.waybillSendDate ? delivery.waybillSendDate.toISOString().slice(0, 10) : null,
      parcelWeightG: delivery.parcelWeightG, parcelSeats: delivery.parcelSeats,
      codAmount: delivery.codAmount, cityRef: delivery.cityRef, warehouseRef: delivery.warehouseRef,
    };
    const changed = (Object.keys(next) as Array<keyof typeof next>).filter((k) => next[k] !== before[k]);
    if (changed.length === 0) return { changed: false };
    await tx.delivery.update({
      where: { id: delivery.id },
      data: {
        ...next,
        waybillSendDate: next.waybillSendDate ? localDateToDb(next.waybillSendDate) : null,
        // The customer in Nova Poshta was made with the old name or phone (D-078).
        ...(next.recipientName !== before.recipientName || next.recipientPhone !== before.recipientPhone
          ? { recipientCounterpartyRef: null, recipientContactRef: null }
          : {}),
      },
    });
    await audit(tx, actor, "delivery.waybill_card", { type: "Booking", id: input.bookingId }, {
      changed,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])),
      after: Object.fromEntries(changed.map((k) => [k, next[k]])),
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
      customerId: booking.customerId, bookingId: booking.id,
      // The first address answers «адресу надішлемо» (D-084); later ones are a change.
      template: delivery.pickupAddress ? Template.PICKUP_DETAILS_CHANGED : Template.PICKUP_ADDRESS, eventKey: randomUUID(),
      payload: { number: booking.number, address: input.address },
    });
  });
}
