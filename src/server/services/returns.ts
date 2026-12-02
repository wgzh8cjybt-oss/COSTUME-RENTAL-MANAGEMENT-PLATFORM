import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { withTransaction } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { audit } from "./audit";
import { depositVerdict } from "./deposit-after-check";
import { markDamagedInTx, retireUnitInTx, startMaintenanceInTx } from "./inventory";
import { lockBooking } from "./ledger";
import { notifyStaff, Template } from "./notifications";
import { transitionInTx } from "./booking/lifecycle";
import { setUnitState } from "./unit-state";
import { parseInput } from "@/server/validation";

/**
 * Return inspection per unit (SPEC §13). A returned unit is never available automatically:
 * the inspection outcome decides its next state.
 */
export const inspectUnitInput = z
  .object({
    bookingId: z.uuid(),
    unitId: z.uuid(),
    completenessOk: z.boolean(),
    missingItems: z.array(z.string().min(1)).optional(),
    isDirty: z.boolean(),
    isDamaged: z.boolean(),
    damageDescription: z.string().min(3).max(2000).optional(),
    /** Inflatables only: blower and battery pack work. */
    blowerOk: z.boolean().optional(),
    batteryOk: z.boolean().optional(),
    outcome: z.enum(["READY", "CLEANING", "REPAIR", "DAMAGED", "RETIRED"]),
    expectedReadyAt: z.date().optional(),
    notes: z.string().max(2000).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.isDamaged && !v.damageDescription) {
      ctx.addIssue({ code: "custom", message: "Describe the damage", path: ["damageDescription"] });
    }
    const techFault = v.blowerOk === false || v.batteryOk === false;
    if (v.outcome === "READY" && (v.isDirty || v.isDamaged || !v.completenessOk || techFault)) {
      ctx.addIssue({ code: "custom", message: "A dirty, damaged, incomplete or faulty unit cannot be READY", path: ["outcome"] });
    }
  });

export async function inspectUnit(actor: Actor, raw: z.input<typeof inspectUnitInput>, opts: { now?: Date } = {}) {
  const input = parseInput(inspectUnitInput, raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "return.inspect");
  const now = opts.now ?? new Date();
  return withTransaction(async (tx) => {
    await lockBooking(tx, input.bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      include: { items: { where: { isActive: true }, include: { product: true, units: { where: { isActive: true } } } } },
    });
    if (booking.status !== "RETURNED" && booking.status !== "INSPECTION") {
      throw new DomainError("INVALID_TRANSITION", "Mark the return first");
    }
    const item = booking.items.find((i) => i.units.some((u) => u.unitId === input.unitId));
    if (!item) throw new DomainError("NOT_FOUND", "Unit is not part of this booking");
    const unit = await tx.costumeUnit.findUniqueOrThrow({ where: { id: input.unitId } });
    if (unit.state !== "AWAITING_INSPECTION") throw new DomainError("CONFLICT", "Unit is not awaiting inspection");
    const inflatable = item.product.isInflatable;

    const inspection = await tx.returnInspection.create({
      data: {
        bookingId: booking.id, unitId: input.unitId, completenessOk: input.completenessOk,
        missingItems: input.missingItems as Prisma.InputJsonValue | undefined, isDirty: input.isDirty, isDamaged: input.isDamaged,
        blowerOk: inflatable ? (input.blowerOk ?? null) : null, batteryOk: inflatable ? (input.batteryOk ?? null) : null,
        outcome: input.outcome, expectedReadyAt: input.expectedReadyAt ?? null, notes: input.notes,
        inspectedById: actorId(actor), inspectedAt: now,
      },
    });
    if (inflatable && (input.blowerOk !== undefined || input.batteryOk !== undefined)) {
      const faulty = input.blowerOk === false || input.batteryOk === false;
      await tx.costumeUnit.update({
        where: { id: input.unitId },
        data: { techStatus: faulty ? "FAULTY" : "OK", techCheckedAt: now, ...(faulty ? { faults: input.notes ?? null } : {}) },
      });
    }

    if (booking.status === "RETURNED") {
      await transitionInTx(tx, actor, { bookingId: booking.id, to: "INSPECTION", at: now });
    }

    switch (input.outcome) {
      case "READY":
        await setUnitState(tx, input.unitId, "AVAILABLE", actor, { reason: "inspection_ok", readyAt: null });
        break;
      case "CLEANING":
      case "REPAIR":
        await startMaintenanceInTx(tx, actor, {
          unitId: input.unitId, type: input.outcome, expectedReadyAt: input.expectedReadyAt, notes: input.notes, bookingId: booking.id,
        }, now);
        break;
      case "DAMAGED":
        break; // handled below via damage report
      case "RETIRED":
        await retireUnitInTx(tx, actor, { unitId: input.unitId, reason: input.notes ?? "retired_after_return" }, now);
        break;
    }
    if (input.isDamaged || input.outcome === "DAMAGED") {
      if (input.outcome === "DAMAGED") {
        await markDamagedInTx(tx, actor, {
          unitId: input.unitId, description: input.damageDescription ?? input.notes ?? "damaged", bookingId: booking.id, inspectionId: inspection.id,
        }, now);
      } else {
        await tx.damageReport.create({
          data: {
            unitId: input.unitId, bookingId: booking.id, inspectionId: inspection.id,
            description: input.damageDescription!, createdById: actorId(actor),
          },
        });
      }
    }
    await audit(tx, actor, "return.inspect", { type: "Booking", id: booking.id }, { unitId: input.unitId, outcome: input.outcome });

    // All units inspected → booking completed (D-028). Deposit settlement stays independent.
    const unitIds = booking.items.flatMap((i) => i.units.map((u) => u.unitId));
    const inspected = await tx.returnInspection.count({ where: { bookingId: booking.id, unitId: { in: unitIds } } });
    let completed = false;
    if (inspected === unitIds.length) {
      await transitionInTx(tx, actor, { bookingId: booking.id, to: "COMPLETED", at: now });
      completed = true;
      // The deposit after the check (D-096): all fine → return it; damage → keep it. Owners decide, by hand.
      const verdict = await depositVerdict(tx, booking.id);
      if (verdict.held > 0) {
        await notifyStaff(tx, {
          bookingId: booking.id, template: Template.ADMIN_DEPOSIT_DECISION, eventKey: booking.id, roles: ["OWNER"],
          payload: { number: booking.number, amount: verdict.held, damaged: verdict.damaged, reasons: verdict.reasons },
        });
      }
    }
    return { inspectionId: inspection.id, completed };
  });
}
