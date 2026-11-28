import { z } from "zod";
import type { MaintenanceType, UnitState } from "@/generated/prisma/enums";
import { withTransaction, isUniqueViolation, type Tx } from "@/server/db/tx";
import { getPrisma } from "@/server/db/client";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { hasOverlap, lockUnit } from "./availability";
import { audit } from "./audit";
import { postUnitExpense } from "./ledger";
import { relocateConflictingBookings, type RelocationResult } from "./booking/relocate";
import { setUnitState } from "./unit-state";
import { parseInput } from "@/server/validation";

/** Physical units (CostumeUnit): intake, state, maintenance, manual blocks (SPEC §5, §7). */

const invNumber = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9\-_.]*$/, "Latin letters, digits, - _ .")
  .transform((s) => s.toUpperCase());

export const createUnitInput = z
  .object({
    productId: z.uuid(),
    variantId: z.uuid(),
    /** Explicit number, or `inventoryPrefix` to generate PREFIX-NNN (D-023). */
    inventoryNumber: invNumber.optional(),
    inventoryPrefix: z.string().trim().regex(/^[A-Za-z]{2,10}$/).transform((s) => s.toUpperCase()).optional(),
    locationId: z.uuid().optional(),
    acquiredAt: z.date().optional(),
    purchaseCost: z.int().min(0).optional(),
    dayPriceOverride: z.int().min(0).optional(),
    depositOverride: z.int().min(0).optional(),
    notes: z.string().max(2000).optional(),
    powerType: z.string().max(100).optional(),
    hasBatteryPack: z.boolean().optional(),
    batteryCondition: z.string().max(200).optional(),
    techStatus: z.enum(["UNCHECKED", "OK", "FAULTY"]).optional(),
    instructions: z.string().max(4000).optional(),
  })
  .refine((v) => v.inventoryNumber || v.inventoryPrefix, { message: "inventoryNumber or inventoryPrefix is required" });

/** Next free PREFIX-NNN number (at least 3 digits). */
export async function nextInventoryNumber(tx: Tx, prefix: string): Promise<string> {
  const rows = await tx.$queryRaw<{ max: number | null }[]>`
    SELECT MAX(substring("inventoryNumber" FROM '^' || ${prefix} || '-([0-9]+)$')::int) AS max
    FROM "CostumeUnit" WHERE "inventoryNumber" ~ ('^' || ${prefix} || '-[0-9]+$')`;
  const next = (rows[0]?.max ?? 0) + 1;
  return `${prefix}-${String(next).padStart(3, "0")}`;
}

export async function createUnit(actor: Actor, raw: z.input<typeof createUnitInput>) {
  const input = parseInput(createUnitInput, raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.create");
  try {
    return await withTransaction(async (tx) => {
      const variant = await tx.productVariant.findUnique({ where: { id: input.variantId }, include: { product: true } });
      if (!variant || variant.productId !== input.productId) {
        throw new DomainError("VALIDATION", "Variant does not belong to the product");
      }
      const inflatable = variant.product.isInflatable;
      const inventoryNumber = input.inventoryNumber ?? (await nextInventoryNumber(tx, input.inventoryPrefix!));
      const unit = await tx.costumeUnit.create({
        data: {
          inventoryNumber,
          productId: input.productId,
          variantId: input.variantId,
          locationId: input.locationId,
          acquiredAt: input.acquiredAt,
          purchaseCost: input.purchaseCost,
          dayPriceOverride: input.dayPriceOverride,
          depositOverride: input.depositOverride,
          notes: input.notes,
          powerType: inflatable ? input.powerType : null,
          hasBatteryPack: inflatable ? input.hasBatteryPack : null,
          batteryCondition: inflatable ? input.batteryCondition : null,
          techStatus: input.techStatus ?? "UNCHECKED",
          techCheckedAt: input.techStatus && input.techStatus !== "UNCHECKED" ? new Date() : null,
          instructions: input.instructions,
        },
      });
      await tx.unitStateHistory.create({
        data: { unitId: unit.id, toState: "AVAILABLE", actorType: actor.type, actorId: actorId(actor), reason: "intake" },
      });
      await audit(tx, actor, "unit.create", { type: "CostumeUnit", id: unit.id }, { inventoryNumber });
      return unit;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new DomainError("CONFLICT", "Inventory number already exists");
    throw error;
  }
}

const OPEN_ENDED = null;

/** Recomputes `readyAt` from open maintenance tasks: latest date, or null if any task has no date. */
async function recomputeReadyAt(tx: Tx, unitId: string): Promise<{ open: number; readyAt: Date | null }> {
  const open = await tx.maintenanceTask.findMany({ where: { unitId, status: "OPEN" }, select: { expectedReadyAt: true } });
  if (open.length === 0) return { open: 0, readyAt: null };
  if (open.some((t) => t.expectedReadyAt === null)) return { open: open.length, readyAt: OPEN_ENDED };
  const max = Math.max(...open.map((t) => t.expectedReadyAt!.getTime()));
  return { open: open.length, readyAt: new Date(max) };
}

function stateForMaintenance(type: MaintenanceType): UnitState {
  return type === "CLEANING" || type === "DRYING" ? "CLEANING" : "REPAIR";
}

export const startMaintenanceInput = z.object({
  unitId: z.uuid(),
  type: z.enum(["CLEANING", "DRYING", "REPAIR", "TECH_CHECK"]),
  /** Expected ready time; without it the unit is blocked indefinitely (stage 2, answer 3). */
  expectedReadyAt: z.date().optional(),
  notes: z.string().max(2000).optional(),
  bookingId: z.uuid().optional(),
});

export async function startMaintenanceInTx(
  tx: Tx,
  actor: Actor,
  input: z.infer<typeof startMaintenanceInput>,
  now: Date,
): Promise<{ taskId: string; relocation: RelocationResult }> {
  const unit = await lockUnit(tx, input.unitId);
  if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
  if (unit.state === "RETIRED") throw new DomainError("CONFLICT", "Unit is retired");
  if (input.expectedReadyAt && input.expectedReadyAt <= now) {
    throw new DomainError("VALIDATION", "expectedReadyAt must be in the future");
  }
  const task = await tx.maintenanceTask.create({
    data: {
      unitId: input.unitId, type: input.type, expectedReadyAt: input.expectedReadyAt ?? null, notes: input.notes,
      bookingId: input.bookingId ?? null, createdById: actorId(actor), startedAt: now,
    },
  });
  const { readyAt } = await recomputeReadyAt(tx, input.unitId);
  const target: UnitState = unit.state === "DAMAGED" ? "DAMAGED" : stateForMaintenance(input.type);
  await setUnitState(tx, input.unitId, target, actor, { reason: `maintenance:${input.type}`, readyAt, now });
  const relocation = await relocateConflictingBookings(tx, {
    unitId: input.unitId, window: { startsAt: now, endsAt: readyAt }, actor, reason: `maintenance:${input.type}`, now,
  });
  await audit(tx, actor, "unit.maintenance_start", { type: "CostumeUnit", id: input.unitId }, {
    taskId: task.id, type: input.type, readyAt: readyAt?.toISOString() ?? null,
  });
  return { taskId: task.id, relocation };
}

export async function startMaintenance(actor: Actor, raw: z.input<typeof startMaintenanceInput>, opts: { now?: Date } = {}) {
  const input = parseInput(startMaintenanceInput, raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.maintenance_start");
  return withTransaction((tx) => startMaintenanceInTx(tx, actor, input, opts.now ?? new Date()));
}

export const setReadyAtInput = z.object({ taskId: z.uuid(), expectedReadyAt: z.date().nullable() });

/** Staff sets or changes the expected ready date of an open maintenance task. */
export async function setMaintenanceReadyAt(actor: Actor, raw: z.input<typeof setReadyAtInput>, opts: { now?: Date } = {}) {
  const input = parseInput(setReadyAtInput, raw);
  const now = opts.now ?? new Date();
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.maintenance_ready_at");
  return withTransaction(async (tx) => {
    const task = await tx.maintenanceTask.findUnique({ where: { id: input.taskId } });
    if (!task || task.status !== "OPEN") throw new DomainError("NOT_FOUND", "Open maintenance task not found");
    await lockUnit(tx, task.unitId);
    await tx.maintenanceTask.update({ where: { id: task.id }, data: { expectedReadyAt: input.expectedReadyAt } });
    const { readyAt } = await recomputeReadyAt(tx, task.unitId);
    await tx.costumeUnit.update({ where: { id: task.unitId }, data: { readyAt } });
    const relocation = await relocateConflictingBookings(tx, {
      unitId: task.unitId, window: { startsAt: now, endsAt: readyAt }, actor, reason: `maintenance:${task.type}`, now,
    });
    await audit(tx, actor, "unit.maintenance_ready_at", { type: "MaintenanceTask", id: task.id }, {
      readyAt: readyAt?.toISOString() ?? null,
    });
    return { readyAt, relocation };
  });
}

export const completeMaintenanceInput = z.object({
  taskId: z.uuid(),
  cost: z.int().positive().optional(),
  notes: z.string().max(2000).optional(),
});

/** Closes a task; when no open tasks remain the unit becomes AVAILABLE. Cost → EXPENSE entry. */
export async function completeMaintenance(actor: Actor, raw: z.input<typeof completeMaintenanceInput>, opts: { now?: Date } = {}) {
  const input = parseInput(completeMaintenanceInput, raw);
  const now = opts.now ?? new Date();
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.maintenance_complete");
  return withTransaction(async (tx) => {
    const task = await tx.maintenanceTask.findUnique({ where: { id: input.taskId } });
    if (!task || task.status !== "OPEN") throw new DomainError("NOT_FOUND", "Open maintenance task not found");
    const unit = await lockUnit(tx, task.unitId);
    if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
    await tx.maintenanceTask.update({
      where: { id: task.id },
      data: { status: "DONE", completedAt: now, cost: input.cost, notes: input.notes ?? task.notes },
    });
    if (input.cost) {
      await postUnitExpense(tx, actor, { unitId: task.unitId, amount: input.cost, reason: `maintenance:${task.type}`, bookingId: task.bookingId });
    }
    if (task.type === "CLEANING" || task.type === "DRYING") {
      await tx.costumeUnit.update({ where: { id: task.unitId }, data: { lastCleanedAt: now } });
    }
    const { open, readyAt } = await recomputeReadyAt(tx, task.unitId);
    if (open === 0 && unit.state !== "DAMAGED") {
      await setUnitState(tx, task.unitId, "AVAILABLE", actor, { reason: "maintenance_done", readyAt: null, now });
    } else {
      await tx.costumeUnit.update({ where: { id: task.unitId }, data: { readyAt } });
    }
    await audit(tx, actor, "unit.maintenance_complete", { type: "MaintenanceTask", id: task.id }, { cost: input.cost ?? null });
    return { unitState: open === 0 && unit.state !== "DAMAGED" ? "AVAILABLE" : unit.state };
  });
}

export async function markDamagedInTx(
  tx: Tx,
  actor: Actor,
  input: { unitId: string; description: string; bookingId?: string | null; inspectionId?: string | null; estimatedCost?: number },
  now: Date,
): Promise<RelocationResult> {
  const unit = await lockUnit(tx, input.unitId);
  if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
  await tx.damageReport.create({
    data: {
      unitId: input.unitId, bookingId: input.bookingId ?? null, inspectionId: input.inspectionId ?? null,
      description: input.description, estimatedCost: input.estimatedCost, createdById: actorId(actor),
    },
  });
  await setUnitState(tx, input.unitId, "DAMAGED", actor, { reason: "damaged", readyAt: null, now });
  return relocateConflictingBookings(tx, {
    unitId: input.unitId, window: { startsAt: now, endsAt: null }, actor, reason: "damaged", now,
  });
}

export async function markDamaged(
  actor: Actor,
  raw: { unitId: string; description: string; estimatedCost?: number },
  opts: { now?: Date } = {},
) {
  const input = parseInput(z.object({ unitId: z.uuid(), description: z.string().min(3).max(2000), estimatedCost: z.int().positive().optional() }), raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.damaged");
  return withTransaction((tx) => markDamagedInTx(tx, actor, input, opts.now ?? new Date()));
}

export async function retireUnitInTx(tx: Tx, actor: Actor, input: { unitId: string; reason: string }, now: Date) {
  const unit = await lockUnit(tx, input.unitId);
  if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
  await setUnitState(tx, input.unitId, "RETIRED", actor, { reason: input.reason, readyAt: null, now });
  await releaseManualBlocksFrom(tx, input.unitId, now);
  return relocateConflictingBookings(tx, {
    unitId: input.unitId, window: { startsAt: now, endsAt: null }, actor, reason: "retired", now,
  });
}

async function releaseManualBlocksFrom(tx: Tx, unitId: string, now: Date) {
  await tx.unitAllocation.updateMany({
    where: { unitId, kind: "MANUAL_BLOCK", active: true },
    data: { active: false, releasedAt: now, releaseReason: "unit_retired" },
  });
}

export async function retireUnit(actor: Actor, raw: { unitId: string; reason: string }, opts: { now?: Date } = {}) {
  const input = parseInput(z.object({ unitId: z.uuid(), reason: z.string().min(3).max(500) }), raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.retire");
  return withTransaction(async (tx) => {
    const result = await retireUnitInTx(tx, actor, input, opts.now ?? new Date());
    await audit(tx, actor, "unit.retire", { type: "CostumeUnit", id: input.unitId }, { reason: input.reason });
    return result;
  });
}

export const techCheckInput = z.object({
  unitId: z.uuid(),
  status: z.enum(["OK", "FAULTY"]),
  faults: z.string().max(2000).optional(),
  batteryCondition: z.string().max(200).optional(),
});

/** Technical check of an inflatable's blower and battery; FAULTY blocks booking (SPEC §5). */
export async function recordTechCheck(actor: Actor, raw: z.input<typeof techCheckInput>, opts: { now?: Date } = {}) {
  const input = parseInput(techCheckInput, raw);
  const now = opts.now ?? new Date();
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.tech_check");
  return withTransaction(async (tx) => {
    const unit = await lockUnit(tx, input.unitId);
    if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
    await tx.costumeUnit.update({
      where: { id: input.unitId },
      data: {
        techStatus: input.status, techCheckedAt: now,
        faults: input.status === "FAULTY" ? (input.faults ?? null) : null,
        ...(input.batteryCondition !== undefined ? { batteryCondition: input.batteryCondition } : {}),
      },
    });
    await audit(tx, actor, "unit.tech_check", { type: "CostumeUnit", id: input.unitId }, { status: input.status });
    if (input.status === "FAULTY") {
      return relocateConflictingBookings(tx, {
        unitId: input.unitId, window: { startsAt: now, endsAt: null }, actor, reason: "tech_faulty", now,
      });
    }
    return { reassigned: [], unresolved: [] } satisfies RelocationResult;
  });
}

export const manualBlockInput = z
  .object({
    unitId: z.uuid(),
    startsAt: z.date(),
    endsAt: z.date().nullable(),
    reason: z.string().min(3).max(500),
  })
  .refine((v) => v.endsAt === null || v.endsAt > v.startsAt, { message: "endsAt must be after startsAt" });

/** Manual block of a unit's calendar (photo shoot, repair, internal use) — SPEC §7. */
export async function addManualBlock(actor: Actor, raw: z.input<typeof manualBlockInput>) {
  const input = parseInput(manualBlockInput, raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.block");
  return withTransaction(async (tx) => {
    const unit = await lockUnit(tx, input.unitId);
    if (!unit) throw new DomainError("NOT_FOUND", "Unit not found");
    if (await hasOverlap(tx, input.unitId, { startsAt: input.startsAt, endsAt: input.endsAt })) {
      throw new DomainError("CONFLICT", "The unit is occupied in this period; reassign bookings first");
    }
    const block = await tx.unitAllocation.create({
      data: {
        unitId: input.unitId, kind: "MANUAL_BLOCK", startsAt: input.startsAt, endsAt: input.endsAt,
        reason: input.reason, createdById: actorId(actor),
      },
    });
    await audit(tx, actor, "unit.block", { type: "CostumeUnit", id: input.unitId }, { allocationId: block.id });
    return block;
  });
}

export async function releaseManualBlock(actor: Actor, raw: { allocationId: string }, opts: { now?: Date } = {}) {
  const input = parseInput(z.object({ allocationId: z.uuid() }), raw);
  await authorize(actor, Permission.INVENTORY_MANAGE, "unit.unblock");
  return withTransaction(async (tx) => {
    const res = await tx.unitAllocation.updateMany({
      where: { id: input.allocationId, kind: "MANUAL_BLOCK", active: true },
      data: { active: false, releasedAt: opts.now ?? new Date(), releaseReason: "manual_release" },
    });
    if (res.count === 0) throw new DomainError("NOT_FOUND", "Active manual block not found");
    await audit(tx, actor, "unit.unblock", { type: "UnitAllocation", id: input.allocationId });
  });
}

export async function getUnitHistory(unitId: string) {
  const db = getPrisma();
  const [states, maintenance, damage, rentals] = await Promise.all([
    db.unitStateHistory.findMany({ where: { unitId }, orderBy: { createdAt: "asc" } }),
    db.maintenanceTask.findMany({ where: { unitId }, orderBy: { startedAt: "asc" } }),
    db.damageReport.findMany({ where: { unitId }, orderBy: { createdAt: "asc" } }),
    db.bookingItemUnit.findMany({
      where: { unitId },
      include: { bookingItem: { include: { booking: { select: { number: true, status: true, startDate: true, endDate: true } } } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  return { states, maintenance, damage, rentals };
}
