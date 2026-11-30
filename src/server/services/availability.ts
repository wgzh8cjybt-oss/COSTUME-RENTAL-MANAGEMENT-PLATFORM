import { Prisma } from "@/generated/prisma/client";
import type { TechStatus, UnitState } from "@/generated/prisma/enums";
import { addDays, addHours, kyivDateOf, startOfKyivDay, type LocalDate } from "@/lib/dates";
import type { Db, Tx } from "@/server/db/tx";
import type { RentalPeriod } from "./pricing";
import type { BookingRules } from "./settings";

/**
 * The single place that reads and writes unit occupancy (UnitAllocation).
 * Guarantee chain: unit row lock (FOR UPDATE) → overlap re-check → insert;
 * the PostgreSQL exclusion constraint "UnitAllocation_no_overlap" is the final safety net.
 */

export type Occupancy = { startsAt: Date; endsAt: Date | null };

export type ProductBuffers = { bufferBeforeHours: number | null; bufferAfterHours: number | null };

/**
 * Time a unit is unavailable for a rental:
 * - pickup: [pickupAt − before, returnAt + after);
 * - Nova Poshta: [start of (startDate − outbound transit days) − before,
 *                 start of (endDate + 1 + return transit days) + after).
 * Product buffers override the global ones (SPEC §5).
 */
export function computeOccupancy(period: RentalPeriod, rules: BookingRules, product: ProductBuffers): Occupancy {
  const before = product.bufferBeforeHours ?? rules.bufferBeforeHours;
  const after = product.bufferAfterHours ?? rules.bufferAfterHours;
  if (period.method === "PICKUP") {
    return { startsAt: addHours(period.pickupAt, -before), endsAt: addHours(period.returnAt, after) };
  }
  const shipDay = addDays(period.startDate, -rules.outboundTransitDays);
  const backDay = addDays(period.endDate, 1 + rules.returnTransitDays);
  return {
    startsAt: addHours(startOfKyivDay(shipDay), -before),
    endsAt: addHours(startOfKyivDay(backDay), after),
  };
}

/**
 * A purchase (D-066) takes the unit from the moment of ordering, for good: the open-ended period
 * collides with any later rental, so a unit with rentals ahead can never be sold (bookings stay safe).
 */
export function saleOccupancy(now: Date): Occupancy {
  return { startsAt: now, endsAt: null };
}

/** Moment after which the rental counts as overdue. */
export function returnDeadline(period: RentalPeriod): Date {
  return period.method === "PICKUP" ? period.returnAt : startOfKyivDay(addDays(period.endDate, 1));
}

/** Earliest date a Nova Poshta parcel must leave, or the pickup preparation start. */
export function isTooSoon(period: RentalPeriod, rules: BookingRules, product: ProductBuffers, now: Date): boolean {
  if (period.method === "PICKUP") {
    const before = product.bufferBeforeHours ?? rules.bufferBeforeHours;
    return addHours(period.pickupAt, -before) < now;
  }
  const shipDay: LocalDate = addDays(period.startDate, -rules.outboundTransitDays);
  return shipDay < kyivDateOf(now);
}

export type UnitLockRow = {
  id: string;
  productId: string;
  variantId: string;
  state: UnitState;
  readyAt: Date | null;
  techStatus: TechStatus;
  dayPriceOverride: number | null;
  depositOverride: number | null;
};

const MAINTENANCE_STATES: readonly UnitState[] = ["CLEANING", "REPAIR", "DAMAGED"];

/**
 * Why a unit cannot take an occupancy starting at `occStart` (null = eligible).
 * - RETIRED / SOLD: never.
 * - CLEANING / REPAIR / DAMAGED: blocked until `readyAt`; without a date — fully (stage 2, answer 3).
 * - Inflatable: technical status of blower and battery must be OK (SPEC §5, D-025).
 * AWAITING_INSPECTION / RENTED / RESERVED units stay bookable for non-overlapping periods:
 * the previous booking's after-buffer covers inspection; hand-over re-checks the state.
 */
export function unitBlockReason(
  unit: Pick<UnitLockRow, "state" | "readyAt" | "techStatus">,
  occStart: Date,
  isInflatable: boolean,
): string | null {
  if (unit.state === "RETIRED") return "RETIRED";
  if (unit.state === "SOLD") return "SOLD";
  if (MAINTENANCE_STATES.includes(unit.state)) {
    if (unit.readyAt === null) return "MAINTENANCE_NO_DATE";
    if (unit.readyAt > occStart) return "MAINTENANCE_UNTIL";
  }
  if (isInflatable && unit.techStatus !== "OK") return "TECH_NOT_OK";
  return null;
}

function rangeSql(occ: Occupancy): Prisma.Sql {
  return Prisma.sql`tstzrange(${occ.startsAt}::timestamptz, ${occ.endsAt}::timestamptz, '[)')`;
}

/** Ids of units of `variantId` that look free for `occ` (no locks; re-checked after locking). */
export async function findCandidateUnitIds(
  db: Db,
  input: {
    variantId: string;
    occ: Occupancy;
    isInflatable: boolean;
    excludeUnitIds?: string[];
    preferUnitIds?: string[];
    ignoreAllocationIds?: string[];
  },
): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT u.id::text AS id
    FROM "CostumeUnit" u
    WHERE u."variantId" = ${input.variantId}::uuid
      AND u.state NOT IN ('RETIRED', 'SOLD')
      AND NOT (u.state IN ('CLEANING', 'REPAIR', 'DAMAGED')
               AND (u."readyAt" IS NULL OR u."readyAt" > ${input.occ.startsAt}::timestamptz))
      AND (${input.isInflatable}::boolean = false OR u."techStatus" = 'OK')
      AND NOT (u.id = ANY(${input.excludeUnitIds ?? []}::uuid[]))
      AND NOT EXISTS (
        SELECT 1 FROM "UnitAllocation" a
        WHERE a."unitId" = u.id AND a.active
          AND a.period && ${rangeSql(input.occ)}
          AND NOT (a.id = ANY(${input.ignoreAllocationIds ?? []}::uuid[])))
    ORDER BY (u.id = ANY(${input.preferUnitIds ?? []}::uuid[])) DESC, u.id`;
  return rows.map((r) => r.id);
}

export async function lockUnit(tx: Tx, unitId: string): Promise<UnitLockRow | null> {
  const rows = await tx.$queryRaw<UnitLockRow[]>`
    SELECT id::text AS id, "productId"::text AS "productId", "variantId"::text AS "variantId",
           state, "readyAt", "techStatus", "dayPriceOverride", "depositOverride"
    FROM "CostumeUnit" WHERE id = ${unitId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

export async function hasOverlap(
  db: Db,
  unitId: string,
  occ: Occupancy,
  ignoreAllocationIds: string[] = [],
): Promise<boolean> {
  const rows = await db.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one FROM "UnitAllocation" a
    WHERE a."unitId" = ${unitId}::uuid AND a.active
      AND a.period && ${rangeSql(occ)}
      AND NOT (a.id = ANY(${ignoreAllocationIds}::uuid[]))
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * Locks and returns up to `quantity` units of the variant that are free for `occ`.
 * Callers must run inside a transaction and insert allocations before committing.
 */
export async function pickUnits(
  tx: Tx,
  input: {
    variantId: string;
    quantity: number;
    occ: Occupancy;
    isInflatable: boolean;
    excludeUnitIds?: string[];
    preferUnitIds?: string[];
    ignoreAllocationIds?: string[];
    /** Units must currently be in this state (e.g. AVAILABLE when the booking is already being prepared). */
    requireState?: UnitState;
  },
): Promise<UnitLockRow[]> {
  const candidates = await findCandidateUnitIds(tx, input);
  const chosen: UnitLockRow[] = [];
  for (const id of candidates) {
    if (chosen.length === input.quantity) break;
    const unit = await lockUnit(tx, id);
    if (!unit || unit.variantId !== input.variantId) continue;
    if (unitBlockReason(unit, input.occ.startsAt, input.isInflatable) !== null) continue;
    if (input.requireState && unit.state !== input.requireState) continue;
    if (await hasOverlap(tx, id, input.occ, input.ignoreAllocationIds)) continue;
    chosen.push(unit);
  }
  return chosen;
}

export async function countAvailableUnits(
  db: Db,
  input: { variantId: string; occ: Occupancy; isInflatable: boolean; ignoreAllocationIds?: string[] },
): Promise<number> {
  return (await findCandidateUnitIds(db, input)).length;
}

export async function createBookingAllocation(
  tx: Tx,
  input: { unitId: string; bookingItemUnitId: string; occ: Occupancy; createdById: string | null },
): Promise<string> {
  const row = await tx.unitAllocation.create({
    data: {
      unitId: input.unitId,
      kind: "BOOKING",
      bookingItemUnitId: input.bookingItemUnitId,
      startsAt: input.occ.startsAt,
      endsAt: input.occ.endsAt,
      createdById: input.createdById,
    },
    select: { id: true },
  });
  return row.id;
}

export async function releaseAllocations(
  tx: Tx,
  where: Prisma.UnitAllocationWhereInput,
  reason: string,
  now: Date,
): Promise<number> {
  const res = await tx.unitAllocation.updateMany({
    where: { ...where, active: true },
    data: { active: false, releasedAt: now, releaseReason: reason },
  });
  return res.count;
}

/** Active booking allocations of a unit overlapping a window (for maintenance conflicts). */
export async function findBookingAllocationsInWindow(
  db: Db,
  unitId: string,
  occ: Occupancy,
): Promise<Array<{ id: string; bookingItemUnitId: string }>> {
  return db.$queryRaw<Array<{ id: string; bookingItemUnitId: string }>>`
    SELECT a.id::text AS id, a."bookingItemUnitId"::text AS "bookingItemUnitId"
    FROM "UnitAllocation" a
    WHERE a."unitId" = ${unitId}::uuid AND a.active AND a.kind = 'BOOKING'
      AND a.period && ${rangeSql(occ)}
    ORDER BY lower(a.period)`;
}

/**
 * Free units per Kyiv calendar day for a variant (date-picker preview). A day counts as free
 * when some eligible unit has no occupancy during the whole day; buffers of the new rental are
 * checked later by the exact availability check.
 */
export async function dailyFreeUnits(
  db: Db,
  input: { variantId: string; isInflatable: boolean; from: string; to: string },
): Promise<Array<{ date: string; free: number }>> {
  const rows = await db.$queryRaw<Array<{ date: string; free: number }>>`
    WITH days AS (
      SELECT gs::date AS day,
             (gs::date::timestamp AT TIME ZONE 'Europe/Kyiv') AS s,
             ((gs::date + 1)::timestamp AT TIME ZONE 'Europe/Kyiv') AS e
      FROM generate_series(${input.from}::date, ${input.to}::date, interval '1 day') gs)
    SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COUNT(u.id)::int AS free
    FROM days
    LEFT JOIN "CostumeUnit" u
      ON u."variantId" = ${input.variantId}::uuid
     AND u.state NOT IN ('RETIRED', 'SOLD')
     AND NOT (u.state IN ('CLEANING', 'REPAIR', 'DAMAGED') AND (u."readyAt" IS NULL OR u."readyAt" > days.s))
     AND (${input.isInflatable}::boolean = false OR u."techStatus" = 'OK')
     AND NOT EXISTS (
       SELECT 1 FROM "UnitAllocation" a
       WHERE a."unitId" = u.id AND a.active AND a.period && tstzrange(days.s, days.e, '[)'))
    GROUP BY days.day
    ORDER BY days.day`;
  return rows;
}
