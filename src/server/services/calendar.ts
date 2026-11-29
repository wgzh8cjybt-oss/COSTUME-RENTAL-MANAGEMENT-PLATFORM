import { z } from "zod";
import type { BookingStatus, UnitState } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { parseInput } from "@/server/validation";

/** Calendar categories shown with colours (SPEC §8). */
export type CalendarCategory =
  | "BOOKED" | "ISSUED" | "RETURN_EXPECTED" | "OVERDUE" | "INSPECTION" | "CLEANING" | "REPAIR" | "BLOCKED";

export function categoryOfBooking(status: BookingStatus): CalendarCategory {
  switch (status) {
    case "SHIPPED_TO_CUSTOMER": case "DELIVERED_TO_CUSTOMER": case "RENTAL_ACTIVE": return "ISSUED";
    case "RETURN_EXPECTED": case "RETURN_SHIPPED": return "RETURN_EXPECTED";
    case "OVERDUE": return "OVERDUE";
    case "RETURNED": case "INSPECTION": return "INSPECTION";
    default: return "BOOKED";
  }
}

function categoryOfUnitState(state: UnitState): CalendarCategory | null {
  if (state === "CLEANING") return "CLEANING";
  if (state === "REPAIR" || state === "DAMAGED") return "REPAIR";
  if (state === "AWAITING_INSPECTION") return "INSPECTION";
  return null;
}

export type CalendarSegment = {
  category: CalendarCategory;
  /** Full occupancy incl. buffers. */
  startsAt: Date;
  endsAt: Date | null;
  booking?: { id: string; number: string; status: BookingStatus; startDate: string; endDate: string };
  reason?: string | null;
};

export const calendarQuery = z
  .object({
    from: z.date(),
    to: z.date(),
    productId: z.uuid().optional(),
    variantId: z.uuid().optional(),
    unitId: z.uuid().optional(),
  })
  .refine((q) => q.to > q.from, { message: "to must be after from" })
  .refine((q) => q.to.getTime() - q.from.getTime() <= 1000 * 3600 * 24 * 370, { message: "At most ~1 year per request" });

/** Occupancy of each unit in [from, to): real bookings, manual blocks, maintenance (SPEC §8). */
export async function getUnitCalendar(actor: Actor, raw: z.input<typeof calendarQuery>, opts: { now?: Date } = {}) {
  const q = parseInput(calendarQuery, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "calendar.view");
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const units = await db.costumeUnit.findMany({
    where: {
      state: { not: "RETIRED" },
      ...(q.unitId ? { id: q.unitId } : {}),
      ...(q.variantId ? { variantId: q.variantId } : {}),
      ...(q.productId ? { productId: q.productId } : {}),
    },
    select: { id: true, inventoryNumber: true, productId: true, variantId: true, state: true, readyAt: true },
    orderBy: { inventoryNumber: "asc" },
  });
  const ids = units.map((u) => u.id);
  const allocations = ids.length
    ? await db.$queryRaw<Array<{
        unitId: string; kind: "BOOKING" | "MANUAL_BLOCK"; startsAt: Date; endsAt: Date | null; reason: string | null;
        bookingId: string | null; number: string | null; status: BookingStatus | null; startDate: Date | null; endDate: Date | null;
      }>>`
        SELECT a."unitId"::text AS "unitId", a.kind, a."startsAt", a."endsAt", a.reason,
               b.id::text AS "bookingId", b.number, b.status, b."startDate", b."endDate"
        FROM "UnitAllocation" a
        LEFT JOIN "BookingItemUnit" s ON s.id = a."bookingItemUnitId"
        LEFT JOIN "BookingItem" i ON i.id = s."bookingItemId"
        LEFT JOIN "Booking" b ON b.id = i."bookingId"
        WHERE a.active AND a."unitId" = ANY(${ids}::uuid[])
          AND a.period && tstzrange(${q.from}::timestamptz, ${q.to}::timestamptz, '[)')
        ORDER BY a."startsAt"`
    : [];
  return units.map((u) => {
    const segments: CalendarSegment[] = allocations
      .filter((a) => a.unitId === u.id)
      .map((a) =>
        a.kind === "MANUAL_BLOCK" || !a.bookingId
          ? { category: "BLOCKED" as const, startsAt: a.startsAt, endsAt: a.endsAt, reason: a.reason }
          : {
              category: categoryOfBooking(a.status!), startsAt: a.startsAt, endsAt: a.endsAt,
              booking: {
                id: a.bookingId, number: a.number!, status: a.status!,
                startDate: a.startDate!.toISOString().slice(0, 10), endDate: a.endDate!.toISOString().slice(0, 10),
              },
            },
      );
    const stateCategory = categoryOfUnitState(u.state);
    if (stateCategory) segments.unshift({ category: stateCategory, startsAt: now, endsAt: u.readyAt, reason: u.state });
    return { unit: { id: u.id, inventoryNumber: u.inventoryNumber, state: u.state, readyAt: u.readyAt }, segments };
  });
}
