import type { BookingStatus, Prisma } from "@/generated/prisma/client";
import { normalizeUaPhone } from "@/lib/phone";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, hasPermission, Permission } from "@/server/auth/permissions";
import { computeBalances } from "./ledger";

/** Read models for the admin bot (lists, search, booking card, quick stats). */

export const BOOKING_GROUPS = {
  new: ["NEW_REQUEST", "RESERVED", "AWAITING_PAYMENT"],
  toShip: ["PREPARING", "READY_TO_SHIP"],
  active: ["SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE"],
  returns: ["RETURN_EXPECTED", "RETURN_SHIPPED"],
  overdue: ["OVERDUE"],
  inspection: ["RETURNED", "INSPECTION"],
} as const satisfies Record<string, readonly BookingStatus[]>;
export type BookingGroup = keyof typeof BOOKING_GROUPS;

const listSelect = {
  id: true, number: true, kind: true, status: true, paymentStatus: true, depositStatus: true, deliveryMethod: true,
  startDate: true, endDate: true, pickupAt: true, returnAt: true, returnDeadline: true, contactName: true, totalDue: true,
} satisfies Prisma.BookingSelect;

export async function listBookingsByGroup(actor: Actor, group: BookingGroup, limit = 15) {
  await authorize(actor, Permission.BOOKINGS_MANAGE, "admin.list");
  return getPrisma().booking.findMany({
    where: { status: { in: [...BOOKING_GROUPS[group]] } },
    select: listSelect,
    orderBy: group === "new" ? { createdAt: "desc" } : { startDate: "asc" },
    take: limit,
  });
}

/** Units that are not available right now (cleaning, repair, damaged). */
export async function listUnitsInMaintenance(actor: Actor) {
  await authorize(actor, Permission.INVENTORY_MANAGE, "admin.maintenance_list");
  return getPrisma().costumeUnit.findMany({
    where: { state: { in: ["CLEANING", "REPAIR", "DAMAGED", "AWAITING_INSPECTION"] } },
    select: {
      id: true, inventoryNumber: true, state: true, readyAt: true, product: { select: { name: true, sku: true } },
      maintenanceTasks: { where: { status: "OPEN" }, select: { id: true, type: true, expectedReadyAt: true } },
    },
    orderBy: { inventoryNumber: "asc" },
    take: 30,
  });
}

/** Search by booking number, name, phone, SKU, inventory number or waybill number (SPEC §15). */
export async function searchBookings(actor: Actor, rawQuery: string, limit = 10) {
  await authorize(actor, Permission.BOOKINGS_MANAGE, "admin.search");
  const q = rawQuery.trim();
  if (q.length < 2) return [];
  const phone = normalizeUaPhone(q);
  const digits = q.replace(/\D/g, "");
  const or: Prisma.BookingWhereInput[] = [
    { number: { contains: q.toUpperCase() } },
    { contactName: { contains: q, mode: "insensitive" } },
    { customer: { username: { equals: q.replace(/^@/, ""), mode: "insensitive" } } },
    { items: { some: { product: { sku: { equals: q.toUpperCase() } } } } },
    { items: { some: { units: { some: { unit: { inventoryNumber: { equals: q.toUpperCase() } } } } } } },
  ];
  if (phone) or.push({ contactPhone: phone }, { delivery: { recipientPhone: phone } });
  if (digits.length >= 8) or.push({ delivery: { waybills: { some: { number: { contains: digits } } } } });
  return getPrisma().booking.findMany({ where: { OR: or }, select: listSelect, orderBy: { createdAt: "desc" }, take: limit });
}

/** Everything the admin card shows; money balances only for users with finance rights. */
export async function getAdminBooking(actor: Actor, bookingId: string) {
  await authorize(actor, Permission.BOOKINGS_MANAGE, "admin.booking_view");
  const db = getPrisma();
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: {
      customer: { select: { firstName: true, lastName: true, username: true, telegramId: true, botBlockedAt: true } },
      items: {
        where: { isActive: true },
        orderBy: { sortOrder: "asc" },
        include: {
          product: { select: { name: true, sku: true, isInflatable: true } },
          variant: { select: { sizeLabel: true } },
          units: {
            where: { isActive: true },
            include: { unit: { select: { id: true, inventoryNumber: true, state: true } }, allocations: { where: { active: true } } },
          },
        },
      },
      delivery: { include: { waybills: { where: { isActive: true } } } },
      inspections: { select: { unitId: true, outcome: true } },
      // Card payments of the order (D-064), newest first.
      paymentIntents: { orderBy: { createdAt: "desc" }, take: 10, select: { amount: true, purpose: true, status: true, createdAt: true, recordedAt: true } },
    },
  });
  if (!booking) return null;
  const entries = await db.ledgerEntry.findMany({
    where: { bookingId },
    select: { id: true, type: true, amount: true, reversesEntryId: true },
  });
  // The other order from the same cart (a rental and a purchase ordered together, D-066).
  const linked = booking.checkoutGroupId
    ? await db.booking.findMany({
        where: { checkoutGroupId: booking.checkoutGroupId, id: { not: booking.id } },
        select: { id: true, number: true, kind: true, status: true },
      })
    : [];
  return { booking, linked, balances: computeBalances(entries), canSeeFinance: hasPermission(actor, Permission.FINANCE) };
}
export type AdminBooking = NonNullable<Awaited<ReturnType<typeof getAdminBooking>>>;

/** Quick report (SPEC §15 «Статистика»). Money figures only with the finance permission. */
export async function adminStats(actor: Actor, now = new Date()) {
  await authorize(actor, Permission.BOOKINGS_MANAGE, "admin.stats");
  const db = getPrisma();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const counts = await db.booking.groupBy({ by: ["status"], _count: { _all: true } });
  const by = (statuses: readonly string[]) => counts.filter((c) => statuses.includes(c.status)).reduce((s, c) => s + c._count._all, 0);
  const createdThisMonth = await db.booking.count({ where: { createdAt: { gte: monthStart } } });
  const units = await db.costumeUnit.groupBy({ by: ["state"], _count: { _all: true } });
  const base = {
    newBookings: by(BOOKING_GROUPS.new),
    toShip: by(BOOKING_GROUPS.toShip),
    active: by(BOOKING_GROUPS.active),
    returns: by(BOOKING_GROUPS.returns),
    overdue: by(BOOKING_GROUPS.overdue),
    inspection: by(BOOKING_GROUPS.inspection),
    createdThisMonth,
    unitsByState: Object.fromEntries(units.map((u) => [u.state, u._count._all])) as Record<string, number>,
  };
  if (!hasPermission(actor, Permission.FINANCE)) return { ...base, money: null };
  const monthEntries = await db.ledgerEntry.findMany({
    where: { occurredAt: { gte: monthStart } },
    select: { id: true, type: true, amount: true, reversesEntryId: true, booking: { select: { kind: true } } },
  });
  const month = computeBalances(monthEntries);
  // Adjustments (price changes, cancellations) belong to the rentals or the purchases they were made for (D-066).
  const salesMonth = computeBalances(monthEntries.filter((e) => e.booking?.kind === "SALE"), monthEntries);
  const rentalsMonth = computeBalances(monthEntries.filter((e) => e.booking?.kind !== "SALE"), monthEntries);
  const all = computeBalances(await db.ledgerEntry.findMany({ select: { id: true, type: true, amount: true, reversesEntryId: true } }));
  return {
    ...base,
    money: {
      rentRevenueMonth: rentalsMonth.rentCharged + rentalsMonth.adjustments,
      /** Purchases this month (D-066): sold units after price changes and cancellations. */
      saleRevenueMonth: salesMonth.saleCharged + salesMonth.adjustments,
      paymentsMonth: month.paid - month.refunded,
      depositsHeldNow: all.depositHeld,
      depositsWithheldMonth: month.depositWithheld,
    },
  };
}
