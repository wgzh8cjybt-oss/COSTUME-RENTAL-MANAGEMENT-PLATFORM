import type { Prisma } from "@/generated/prisma/client";
import { addMinutes, localDateToDb, type LocalDate } from "@/lib/dates";
import { getPrisma } from "@/server/db/client";
import type { Db, Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { createBookingAllocation, findCandidateUnitIds, pickUnits, saleOccupancy, type UnitLockRow } from "../availability";
import { audit } from "../audit";
import { postEntry, refreshMoneyStatus } from "../ledger";
import { notifyCustomer, notifyStaff, Template } from "../notifications";
import type { BusinessSettings } from "../settings";
import { bookingLinesSchema, createDeliveryRow, loadLines, type BookingLine, type CreateBookingResult, type NovaPoshtaRecipient } from "./create";
import { nextBookingNumber } from "./number";

/**
 * Purchases (D-066, owner 30.11.2026): any unit can be sold; the costume's sale price is set by the
 * owner in the panel (no price = rent only). A purchase takes a unit that is free from now on for good
 * (open-ended allocation): a unit with rentals ahead is never sold, so nobody loses a booking. The order
 * is RESERVED at once; when it is handed over / delivered the unit becomes SOLD. No returns (owner).
 */
export type PurchaseLine = { variantId: string; productId: string; requested: number; available: number; salePrice: number | null };

export function salePriceOf(line: BookingLine): number | null {
  return line.variant.product.salePrice;
}

export function assertForSale(lines: BookingLine[]): void {
  const notForSale = lines.filter((l) => salePriceOf(l) === null);
  if (notForSale.length) {
    throw new DomainError("NOT_FOR_SALE", "Some costumes cannot be bought", { variantIds: notForSale.map((l) => l.variant.id) });
  }
}

async function sellableUnits(db: Db, line: BookingLine, now: Date): Promise<number> {
  return (await findCandidateUnitIds(db, { variantId: line.variant.id, occ: saleOccupancy(now), isInflatable: line.variant.product.isInflatable })).length;
}

/** Read-only check for the cart: can these costumes be bought now, and for how much. */
export async function checkPurchase(raw: { items: Array<{ variantId: string; quantity: number }> }, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const lines = await loadLines(db, parseInput(bookingLinesSchema, raw.items), { publishedOnly: true });
  const out: PurchaseLine[] = [];
  for (const l of lines) {
    const salePrice = salePriceOf(l);
    out.push({
      variantId: l.variant.id, productId: l.variant.productId, requested: l.quantity, salePrice,
      available: salePrice === null ? 0 : await sellableUnits(db, l, now),
    });
  }
  return {
    lines: out,
    saleAmount: out.reduce((sum, l) => sum + (l.salePrice ?? 0) * l.requested, 0),
    available: out.every((l) => l.salePrice !== null && l.available >= l.requested),
  };
}

export type SalePlan = {
  customerId: string;
  lines: BookingLine[];
  settings: BusinessSettings;
  now: Date;
  idempotencyKey: string;
  checkoutGroupId: string | null;
  source: "MINI_APP" | "CLIENT_BOT" | "ADMIN";
  deliveryMethod: "PICKUP" | "NOVA_POSHTA";
  /** Hand-over: the pickup time, or the day a Nova Poshta parcel arrives. */
  handover: { date: LocalDate; at: Date | null };
  contactName: string;
  contactPhone: string;
  comment?: string;
  locale: "uk" | "ru";
  novaPoshta?: NovaPoshtaRecipient;
};

/** The purchase inside a transaction: lock and take units for good, persist, ledger, notifications. */
export async function createSaleInTx(tx: Tx, actor: Actor, plan: SalePlan): Promise<CreateBookingResult> {
  const { customerId, lines, settings, now } = plan;
  assertForSale(lines);
  const occ = saleOccupancy(now);
  const picked: Array<{ line: BookingLine; units: UnitLockRow[] }> = [];
  const unavailable: PurchaseLine[] = [];
  for (const line of lines) {
    const units = await pickUnits(tx, { variantId: line.variant.id, quantity: line.quantity, occ, isInflatable: line.variant.product.isInflatable });
    if (units.length < line.quantity) {
      unavailable.push({
        variantId: line.variant.id, productId: line.variant.productId, requested: line.quantity, available: units.length, salePrice: salePriceOf(line),
      });
    }
    picked.push({ line, units });
  }
  if (unavailable.length > 0) {
    throw new DomainError("UNAVAILABLE", "Some costumes cannot be bought now", { purchaseLines: unavailable });
  }

  const saleAmount = picked.reduce((sum, p) => sum + salePriceOf(p.line)! * p.units.length, 0);
  const number = await nextBookingNumber(tx, now, "S");
  const holdExpiresAt = settings.prepayment.enabled && settings.prepayment.holdMinutes ? addMinutes(now, settings.prepayment.holdMinutes) : null;
  const booking = await tx.booking.create({
    data: {
      number,
      kind: "SALE",
      checkoutGroupId: plan.checkoutGroupId,
      customerId,
      status: "RESERVED",
      source: plan.source,
      deliveryMethod: plan.deliveryMethod,
      startDate: localDateToDb(plan.handover.date),
      endDate: localDateToDb(plan.handover.date),
      pickupAt: plan.handover.at,
      returnAt: null,
      returnDeadline: null,
      billableDays: 0,
      holdExpiresAt,
      contactName: plan.contactName,
      contactPhone: plan.contactPhone,
      comment: plan.comment,
      locale: plan.locale,
      rentAmount: 0,
      discountAmount: 0,
      feesAmount: 0,
      deliveryAmount: plan.deliveryMethod === "PICKUP" ? 0 : null,
      depositAmount: 0,
      prepaymentAmount: 0,
      saleAmount,
      totalDue: saleAmount,
      pricingSnapshot: {
        kind: "SALE",
        saleAmount,
        units: picked.flatMap((p) => p.units.map((u) => ({ unitId: u.id, variantId: p.line.variant.id, salePrice: salePriceOf(p.line) }))),
      } as Prisma.InputJsonValue,
      idempotencyKey: plan.idempotencyKey,
      createdAt: now,
    },
  });

  for (const [i, p] of picked.entries()) {
    const price = salePriceOf(p.line)!;
    const item = await tx.bookingItem.create({
      data: {
        bookingId: booking.id, productId: p.line.variant.productId, variantId: p.line.variant.id, quantity: p.line.quantity,
        rentAmount: 0, depositAmount: 0, saleAmount: price * p.units.length, sortOrder: i,
      },
    });
    for (const unit of p.units) {
      const slot = await tx.bookingItemUnit.create({
        data: { bookingItemId: item.id, unitId: unit.id, dayPrice: 0, extraDayPrice: null, rentAmount: 0, depositAmount: 0, salePrice: price },
      });
      await createBookingAllocation(tx, { unitId: unit.id, bookingItemUnitId: slot.id, occ, createdById: actorId(actor) });
    }
  }

  await createDeliveryRow(tx, booking.id, plan, settings);
  await tx.bookingStatusHistory.create({
    data: { bookingId: booking.id, fromStatus: null, toStatus: "RESERVED", actorType: "SYSTEM", reason: "auto_confirmed" },
  });
  await postEntry(tx, actor, { bookingId: booking.id, type: "SALE_CHARGE", amount: saleAmount, occurredAt: now });
  await refreshMoneyStatus(tx, booking.id);
  if (actor.type === "CUSTOMER") {
    await tx.customer.update({ where: { id: customerId }, data: { phone: plan.contactPhone } });
  }
  await audit(tx, actor, "booking.create", { type: "Booking", id: booking.id }, { number, kind: "SALE", totalDue: saleAmount });
  const payload = {
    number, kind: "SALE", deliveryMethod: plan.deliveryMethod, saleAmount, totalDue: saleAmount,
    handoverDate: plan.handover.date, holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
  };
  await notifyCustomer(tx, { customerId, bookingId: booking.id, template: Template.SALE_CONFIRMED, eventKey: booking.id, payload });
  await notifyStaff(tx, {
    bookingId: booking.id, template: Template.ADMIN_NEW_SALE, eventKey: booking.id,
    payload: { ...payload, contactName: plan.contactName, contactPhone: plan.contactPhone, paymentStatus: "UNPAID" },
  });
  return { bookingId: booking.id, number, replayed: false };
}
