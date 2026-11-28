import { z } from "zod";
import { withTransaction } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { lockBooking } from "./ledger";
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
