import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { Product, ProductVariant } from "@/generated/prisma/client";
import { addMinutes, diffDays, isLocalDate, isLocalDateTime, kyivDateOf, kyivLocalToInstant, localDateToDb, wallClockMinutes } from "@/lib/dates";
import { normalizeUaPhone } from "@/lib/phone";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction, type Db, type Tx } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError, isDomainError } from "@/server/errors";
import {
  computeOccupancy,
  countAvailableUnits,
  createBookingAllocation,
  isTooSoon,
  pickUnits,
  returnDeadline,
  type Occupancy,
  type UnitLockRow,
} from "../availability";
import { audit } from "../audit";
import { postEntry, refreshMoneyStatus } from "../ledger";
import { notifyCustomer, notifyStaff, Template } from "../notifications";
import { billableDays, buildQuote, quantityGroupOf, resolveUnitPrice, type RentalPeriod } from "../pricing";
import { isPickupSlot } from "../pickup-schedule";
import { getSettings, requireBookingRules, type BookingRules, type BusinessSettings } from "../settings";
import { nextBookingNumber } from "./number";
import { shiftPeriod } from "./period";
import { parseInput } from "@/server/validation";

const localDate = z.string().refine(isLocalDate, "Expected YYYY-MM-DD");
const localDateTime = z.string().refine(isLocalDateTime, "Expected YYYY-MM-DDTHH:mm (Europe/Kyiv)");
const phone = z.string().transform((v, ctx) => {
  const n = normalizeUaPhone(v);
  if (!n) {
    ctx.addIssue({ code: "custom", message: "Expected a Ukrainian phone number (+380…)" });
    return z.NEVER;
  }
  return n;
});

export const bookingLinesSchema = z
  .array(z.object({ variantId: z.uuid(), quantity: z.int().min(1).max(20) }))
  .min(1)
  .max(30);

export const createBookingInput = z
  .object({
    /** Required when staff creates a booking on behalf of a customer. */
    customerId: z.uuid().optional(),
    /** Client-generated key per checkout attempt; repeats return the same booking. */
    idempotencyKey: z.string().min(8).max(100),
    source: z.enum(["MINI_APP", "CLIENT_BOT", "ADMIN"]).default("MINI_APP"),
    deliveryMethod: z.enum(["PICKUP", "NOVA_POSHTA"]),
    /** Nova Poshta: date the customer receives the parcel / sends it back. */
    startDate: localDate.optional(),
    endDate: localDate.optional(),
    /** Pickup: exact handover and return slots, Kyiv local time. */
    pickupAt: localDateTime.optional(),
    returnAt: localDateTime.optional(),
    items: bookingLinesSchema,
    contactName: z.string().trim().min(2).max(120),
    contactPhone: phone,
    comment: z.string().trim().max(1000).optional(),
    locale: z.enum(["uk", "ru"]).default("uk"),
    novaPoshta: z
      .object({
        recipientName: z.string().trim().min(2).max(120),
        recipientPhone: phone,
        city: z.string().trim().min(2).max(120),
        cityRef: z.string().max(64).optional(),
        warehouse: z.string().trim().min(1).max(200),
        warehouseRef: z.string().max(64).optional(),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.deliveryMethod === "PICKUP" && (!v.pickupAt || !v.returnAt)) {
      ctx.addIssue({ code: "custom", message: "pickupAt and returnAt are required for pickup", path: ["pickupAt"] });
    }
    if (v.deliveryMethod === "NOVA_POSHTA") {
      if (!v.startDate || !v.endDate) {
        ctx.addIssue({ code: "custom", message: "startDate and endDate are required", path: ["startDate"] });
      }
      if (!v.novaPoshta) ctx.addIssue({ code: "custom", message: "Recipient data is required", path: ["novaPoshta"] });
    }
  });
export type CreateBookingInput = z.input<typeof createBookingInput>;

export function buildPeriod(input: {
  deliveryMethod: "PICKUP" | "NOVA_POSHTA";
  startDate?: string;
  endDate?: string;
  pickupAt?: string;
  returnAt?: string;
}): RentalPeriod {
  if (input.deliveryMethod === "PICKUP") {
    const pickupAt = kyivLocalToInstant(input.pickupAt!);
    const returnAt = kyivLocalToInstant(input.returnAt!);
    if (returnAt <= pickupAt) throw new DomainError("VALIDATION", "Return must be after pickup");
    return { method: "PICKUP", startDate: kyivDateOf(pickupAt), endDate: kyivDateOf(returnAt), pickupAt, returnAt };
  }
  if (input.endDate! < input.startDate!) throw new DomainError("VALIDATION", "End date must not be before start date");
  return { method: "NOVA_POSHTA", startDate: input.startDate!, endDate: input.endDate! };
}

type VariantWithProduct = ProductVariant & { product: Product };

export type BookingLine = { variant: VariantWithProduct; quantity: number };

/** Loads and validates requested variants; merges duplicates; sorts by variant id (lock order). */
export async function loadLines(
  db: Db,
  items: Array<{ variantId: string; quantity: number }>,
  opts: { publishedOnly: boolean },
): Promise<BookingLine[]> {
  const merged = new Map<string, number>();
  for (const i of items) merged.set(i.variantId, (merged.get(i.variantId) ?? 0) + i.quantity);
  const variants = await db.productVariant.findMany({
    where: { id: { in: [...merged.keys()] } },
    include: { product: true },
  });
  const lines: BookingLine[] = [];
  for (const [variantId, quantity] of merged) {
    const variant = variants.find((v) => v.id === variantId);
    const bookable =
      variant?.isActive &&
      variant.product.status !== "ARCHIVED" &&
      (!opts.publishedOnly || variant.product.status === "PUBLISHED");
    if (!variant || !bookable) throw new DomainError("NOT_FOUND", "Costume or size is not available for booking", { variantId });
    lines.push({ variant, quantity });
  }
  return lines.sort((a, b) => a.variant.id.localeCompare(b.variant.id));
}

/** Validates the global minimum (hours), min/max rental days per product and lead time; returns billable days. */
export function validateRentalTerms(
  lines: BookingLine[],
  period: RentalPeriod,
  rules: BookingRules,
  now: Date,
  minRentalHours: number | null = null,
): number {
  const days = billableDays(rules.dayMode, period);
  if (minRentalHours !== null) {
    const hours = period.method === "PICKUP" ? wallClockMinutes(period.pickupAt, period.returnAt) / 60 : diffDays(period.startDate, period.endDate) * 24;
    if (hours < minRentalHours) {
      throw new DomainError("RENTAL_TOO_SHORT", "Rental is shorter than the minimum", { minHours: minRentalHours, hours });
    }
  }
  for (const { variant } of lines) {
    const p = variant.product;
    if (p.minDays !== null && days < p.minDays) {
      throw new DomainError("RENTAL_TOO_SHORT", "Rental is shorter than the minimum", { productId: p.id, minDays: p.minDays, days });
    }
    if (p.maxDays !== null && days > p.maxDays) {
      throw new DomainError("RENTAL_TOO_LONG", "Rental is longer than the maximum", { productId: p.id, maxDays: p.maxDays, days });
    }
    if (isTooSoon(period, rules, p, now)) {
      throw new DomainError("TOO_SOON", "Not enough time to prepare or ship the costume", { productId: p.id });
    }
  }
  return days;
}

/** Customers must pick handover / return times from the owner's slots (D-038). Staff may arrange exceptions. */
export function assertPickupSlots(settings: BusinessSettings, period: RentalPeriod): void {
  if (period.method !== "PICKUP") return;
  const bad = [
    !isPickupSlot(settings.pickup, period.pickupAt) && "pickupAt",
    !isPickupSlot(settings.pickup, period.returnAt) && "returnAt",
  ].filter(Boolean) as string[];
  if (bad.length) {
    throw new DomainError("VALIDATION", "Choose a time from the pickup schedule",
      bad.map((path) => ({ path, message: "PICKUP_SLOT_INVALID", code: "custom" })));
  }
}

export type UnavailableLine = { variantId: string; productId: string; requested: number; available: number };

export type Alternatives = {
  /** Other sizes of the same costume that are free for the requested period. */
  otherVariants: Array<{ forVariantId: string; variantId: string; sizeLabel: string; available: number; dayPrice: number; deposit: number }>;
  /** Nearby periods of the same length when the whole order is free. */
  otherDates: Array<{ startDate: string; endDate: string; shiftDays: number }>;
  /** Similar costumes: same category, free for the requested period (D-036). */
  otherProducts: Array<{ forVariantId: string; productId: string; slug: string; name: unknown; variantId: string; sizeLabel: string }>;
};

/** Read-only availability check for the UI (no locks; the final check happens on booking). */
export async function checkAvailability(raw: {
  items: Array<{ variantId: string; quantity: number }>;
  deliveryMethod: "PICKUP" | "NOVA_POSHTA";
  startDate?: string;
  endDate?: string;
  pickupAt?: string;
  returnAt?: string;
}, opts: { now?: Date } = {}) {
  const db = getPrisma();
  const period = buildPeriod(raw);
  const settings = await getSettings(db);
  const rules = requireBookingRules(settings, raw.deliveryMethod);
  const lines = await loadLines(db, parseInput(bookingLinesSchema, raw.items), { publishedOnly: true });
  const days = validateRentalTerms(lines, period, rules, opts.now ?? new Date(), settings.rental.minRentalHours);
  assertPickupSlots(settings, period);
  const result = await countLines(db, lines, period, rules);
  const unavailable = result.filter((l) => l.available < l.requested);
  // Estimate with card prices; the final price uses the units actually assigned (D-020).
  const estimate = buildQuote({
    days,
    units: lines.flatMap((l) =>
      Array.from({ length: l.quantity }, () => ({
        ...resolveUnitPrice(l.variant.product, l.variant, { dayPriceOverride: null, depositOverride: null }),
        quantityGroup: quantityGroupOf(l.variant.product),
      })),
    ),
    rental: settings.rental,
    deliveryAmount: raw.deliveryMethod === "PICKUP" ? 0 : null,
  });
  return {
    billableDays: days,
    estimate,
    lines: result,
    available: unavailable.length === 0,
    alternatives: unavailable.length ? await suggestAlternatives(db, lines, unavailable, period, rules, opts.now ?? new Date()) : null,
  };
}

async function countLines(db: Db, lines: BookingLine[], period: RentalPeriod, rules: BookingRules): Promise<UnavailableLine[]> {
  const out: UnavailableLine[] = [];
  for (const l of lines) {
    const occ = computeOccupancy(period, rules, l.variant.product);
    const available = await countAvailableUnits(db, { variantId: l.variant.id, occ, isInflatable: l.variant.product.isInflatable });
    out.push({ variantId: l.variant.id, productId: l.variant.productId, requested: l.quantity, available });
  }
  return out;
}

const DATE_SHIFTS = [1, -1, 2, -2, 3, -3, 5, -5, 7, -7];

export async function suggestAlternatives(
  db: Db,
  lines: BookingLine[],
  unavailable: UnavailableLine[],
  period: RentalPeriod,
  rules: BookingRules,
  now: Date,
): Promise<Alternatives> {
  const otherVariants: Alternatives["otherVariants"] = [];
  for (const u of unavailable) {
    const line = lines.find((l) => l.variant.id === u.variantId)!;
    const siblings = await db.productVariant.findMany({
      where: { productId: u.productId, isActive: true, id: { not: u.variantId } },
      orderBy: { sortOrder: "asc" },
    });
    const occ = computeOccupancy(period, rules, line.variant.product);
    for (const s of siblings) {
      const available = await countAvailableUnits(db, { variantId: s.id, occ, isInflatable: line.variant.product.isInflatable });
      if (available >= u.requested) {
        const price = resolveUnitPrice(line.variant.product, s, { dayPriceOverride: null, depositOverride: null });
        otherVariants.push({
          forVariantId: u.variantId, variantId: s.id, sizeLabel: s.sizeLabel, available,
          dayPrice: price.dayPrice, deposit: price.deposit,
        });
      }
    }
  }
  const otherDates: Alternatives["otherDates"] = [];
  for (const shift of DATE_SHIFTS) {
    if (otherDates.length >= 3) break;
    const p = shiftPeriod(period, shift);
    if (lines.some((l) => isTooSoon(p, rules, l.variant.product, now))) continue;
    const counts = await countLines(db, lines, p, rules);
    if (counts.every((c) => c.available >= c.requested)) {
      otherDates.push({ startDate: p.startDate, endDate: p.endDate, shiftDays: shift });
    }
  }
  const otherProducts: Alternatives["otherProducts"] = [];
  const excluded = new Set(lines.map((l) => l.variant.productId));
  for (const u of unavailable) {
    const line = lines.find((l) => l.variant.id === u.variantId)!;
    if (!line.variant.product.categoryId) continue;
    const candidates = await db.product.findMany({
      where: {
        categoryId: line.variant.product.categoryId, status: "PUBLISHED", kind: line.variant.product.kind,
        id: { notIn: [...excluded] },
      },
      include: { variants: { where: { isActive: true }, orderBy: { sortOrder: "asc" } } },
      orderBy: [{ isRecommended: "desc" }, { createdAt: "asc" }],
      take: 12,
    });
    for (const p of candidates) {
      if (otherProducts.length >= 4) break;
      const occ = computeOccupancy(period, rules, p);
      for (const v of p.variants) {
        const available = await countAvailableUnits(db, { variantId: v.id, occ, isInflatable: p.isInflatable });
        if (available >= u.requested && !isTooSoon(period, rules, p, now)) {
          otherProducts.push({ forVariantId: u.variantId, productId: p.id, slug: p.slug, name: p.name, variantId: v.id, sizeLabel: v.sizeLabel });
          excluded.add(p.id);
          break;
        }
      }
    }
  }
  return { otherVariants, otherDates, otherProducts };
}

export type CreateBookingResult = { bookingId: string; number: string; replayed: boolean };

/** A rental validated before its transaction (shared by «Забронювати» and the mixed cart, D-066). */
export type RentalPlan = {
  customerId: string;
  input: z.infer<typeof createBookingInput>;
  settings: BusinessSettings;
  rules: BookingRules;
  period: RentalPeriod;
  lines: BookingLine[];
  days: number;
  now: Date;
  /** Set when a purchase is created together with this rental (one cart). */
  checkoutGroupId?: string | null;
};

export async function planRental(
  db: Db,
  actor: Actor,
  input: z.infer<typeof createBookingInput>,
  customerId: string,
  now: Date,
): Promise<RentalPlan> {
  const settings = await getSettings(db);
  const rules = requireBookingRules(settings, input.deliveryMethod);
  const period = buildPeriod(input);
  const lines = await loadLines(db, input.items, { publishedOnly: actor.type === "CUSTOMER" });
  const days = validateRentalTerms(lines, period, rules, now, settings.rental.minRentalHours);
  if (actor.type === "CUSTOMER") assertPickupSlots(settings, period);
  return { customerId, input, settings, rules, period, lines, days, now };
}

/** UNAVAILABLE from a rental, with other sizes / dates / similar costumes to offer. */
export async function withRentalAlternatives(db: Db, plan: RentalPlan, error: DomainError): Promise<DomainError> {
  const details = error.details as { lines?: UnavailableLine[] };
  // Not a shortage of units (e.g. a costume without a price yet, D-071): nothing to suggest.
  if (!details?.lines) return error;
  const alternatives = await suggestAlternatives(db, plan.lines, details.lines, plan.period, plan.rules, plan.now);
  return new DomainError("UNAVAILABLE", error.message, { ...details, alternatives });
}

/**
 * Creates a booking and auto-confirms it (RESERVED) after an atomic availability check
 * over physical units with buffers (SPEC §7). Payment and deposit stay independent.
 */
export async function createBooking(
  actor: Actor,
  raw: CreateBookingInput,
  opts: { now?: Date } = {},
): Promise<CreateBookingResult> {
  const input = parseInput(createBookingInput, raw);
  const now = opts.now ?? new Date();
  let customerId: string;
  if (actor.type === "CUSTOMER") {
    customerId = actor.customerId;
  } else {
    await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.create");
    if (!input.customerId) throw new DomainError("VALIDATION", "customerId is required");
    customerId = input.customerId;
  }
  const db = getPrisma();

  const existing = await db.booking.findUnique({
    where: { customerId_idempotencyKey: { customerId, idempotencyKey: input.idempotencyKey } },
    select: { id: true, number: true },
  });
  if (existing) return { bookingId: existing.id, number: existing.number, replayed: true };

  const plan = await planRental(db, actor, input, customerId, now);
  try {
    return await withTransaction((tx) => createRentalInTx(tx, actor, plan));
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Same idempotency key submitted concurrently: return the booking that won.
      const winner = await db.booking.findUnique({
        where: { customerId_idempotencyKey: { customerId, idempotencyKey: input.idempotencyKey } },
        select: { id: true, number: true },
      });
      if (winner) return { bookingId: winner.id, number: winner.number, replayed: true };
    }
    if (isDomainError(error, "UNAVAILABLE")) throw await withRentalAlternatives(db, plan, error);
    throw error;
  }
}

/** The rental inside a transaction: lock and pick units, price, persist, ledger, notifications. */
export async function createRentalInTx(tx: Tx, actor: Actor, plan: RentalPlan): Promise<CreateBookingResult> {
  const { customerId, input, settings, rules, period, lines, days, now } = plan;
  // 1. Lock and pick physical units for every line (deterministic order).
  const picked: Array<{ line: BookingLine; occ: Occupancy; units: UnitLockRow[] }> = [];
  const unavailable: UnavailableLine[] = [];
  for (const line of lines) {
    const occ = computeOccupancy(period, rules, line.variant.product);
    const units = await pickUnits(tx, {
      variantId: line.variant.id,
      quantity: line.quantity,
      occ,
      isInflatable: line.variant.product.isInflatable,
    });
    if (units.length < line.quantity) {
      unavailable.push({
        variantId: line.variant.id, productId: line.variant.productId, requested: line.quantity, available: units.length,
      });
    }
    picked.push({ line, occ, units });
  }
  if (unavailable.length > 0) {
    throw new DomainError("UNAVAILABLE", "Some costumes are not available for these dates", { lines: unavailable });
  }

  // 2. Price from the units actually assigned (unit overrides apply, D-020).
  const unitPrices = picked.flatMap((p) =>
    p.units.map((u) => ({ ...resolveUnitPrice(p.line.variant.product, p.line.variant, u), quantityGroup: quantityGroupOf(p.line.variant.product) })),
  );
  const quote = buildQuote({
    days,
    units: unitPrices,
    rental: settings.rental,
    deliveryAmount: input.deliveryMethod === "PICKUP" ? 0 : null,
  });

  // 3. Persist booking, lines, unit slots, allocations, delivery, history, ledger.
  const number = await nextBookingNumber(tx, now);
  const holdExpiresAt =
    settings.prepayment.enabled && settings.prepayment.holdMinutes
      ? addMinutes(now, settings.prepayment.holdMinutes)
      : null;
  const booking = await tx.booking.create({
    data: {
      number,
      customerId,
      status: "RESERVED",
      source: input.source,
      deliveryMethod: input.deliveryMethod,
      startDate: localDateToDb(period.startDate),
      endDate: localDateToDb(period.endDate),
      pickupAt: period.method === "PICKUP" ? period.pickupAt : null,
      returnAt: period.method === "PICKUP" ? period.returnAt : null,
      returnDeadline: returnDeadline(period),
      billableDays: days,
      holdExpiresAt,
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      comment: input.comment,
      locale: input.locale,
      rentAmount: quote.rentAmount,
      discountAmount: quote.discountAmount,
      feesAmount: quote.feesAmount,
      deliveryAmount: quote.deliveryAmount,
      depositAmount: quote.depositAmount,
      prepaymentAmount: quote.prepaymentAmount,
      totalDue: quote.totalDue,
      pricingSnapshot: quote as unknown as Prisma.InputJsonValue,
      idempotencyKey: input.idempotencyKey,
      checkoutGroupId: plan.checkoutGroupId ?? null,
      createdAt: now,
    },
  });

  let unitIndex = 0;
  for (const [i, p] of picked.entries()) {
    const lineUnits = p.units.map((u) => ({ unit: u, price: quote.units[unitIndex++]! }));
    const item = await tx.bookingItem.create({
      data: {
        bookingId: booking.id,
        productId: p.line.variant.productId,
        variantId: p.line.variant.id,
        quantity: p.line.quantity,
        rentAmount: lineUnits.reduce((s, x) => s + x.price.rent, 0),
        depositAmount: lineUnits.reduce((s, x) => s + x.price.deposit, 0),
        sortOrder: i,
      },
    });
    for (const { unit, price } of lineUnits) {
      const slot = await tx.bookingItemUnit.create({
        data: {
          bookingItemId: item.id, unitId: unit.id, dayPrice: price.dayPrice, extraDayPrice: price.extraDayPrice,
          rentAmount: price.rent, depositAmount: price.deposit,
        },
      });
      await createBookingAllocation(tx, { unitId: unit.id, bookingItemUnitId: slot.id, occ: p.occ, createdById: actorId(actor) });
    }
  }

  await createDeliveryRow(tx, booking.id, input, settings);

  await tx.bookingStatusHistory.create({
    data: { bookingId: booking.id, fromStatus: null, toStatus: "RESERVED", actorType: "SYSTEM", reason: "auto_confirmed" },
  });

  if (quote.rentAmount > 0) {
    await postEntry(tx, actor, { bookingId: booking.id, type: "RENT_CHARGE", amount: quote.rentAmount, occurredAt: now });
  }
  for (const fee of quote.fees) {
    await postEntry(tx, actor, { bookingId: booking.id, type: "FEE_CHARGE", amount: fee.amount, reason: fee.code, occurredAt: now });
  }
  await refreshMoneyStatus(tx, booking.id);

  if (actor.type === "CUSTOMER") {
    // Remember the phone to prefill the next checkout (needed for the rental anyway).
    await tx.customer.update({ where: { id: customerId }, data: { phone: input.contactPhone } });
  }
  await audit(tx, actor, "booking.create", { type: "Booking", id: booking.id }, { number, totalDue: quote.totalDue });
  const payload = {
    number, startDate: period.startDate, endDate: period.endDate, deliveryMethod: input.deliveryMethod,
    rentAmount: quote.rentAmount, depositAmount: quote.depositAmount, totalDue: quote.totalDue,
    holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
  };
  await notifyCustomer(tx, { customerId, bookingId: booking.id, template: Template.BOOKING_CONFIRMED, eventKey: booking.id, payload });
  await notifyStaff(tx, {
    bookingId: booking.id, template: Template.ADMIN_NEW_BOOKING, eventKey: booking.id,
    payload: { ...payload, contactName: input.contactName, contactPhone: input.contactPhone, paymentStatus: "UNPAID" },
  });
  return { bookingId: booking.id, number, replayed: false };
}

export type NovaPoshtaRecipient = NonNullable<z.infer<typeof createBookingInput>["novaPoshta"]>;

/** Delivery row of an order: Nova Poshta recipient (for the TTN) or the pickup address. */
export async function createDeliveryRow(
  tx: Tx,
  bookingId: string,
  input: { deliveryMethod: "PICKUP" | "NOVA_POSHTA"; novaPoshta?: NovaPoshtaRecipient },
  settings: BusinessSettings,
) {
  await tx.delivery.create({
    data: {
      bookingId,
      method: input.deliveryMethod,
      ...(input.novaPoshta
        ? {
            recipientName: input.novaPoshta.recipientName, recipientPhone: input.novaPoshta.recipientPhone,
            city: input.novaPoshta.city, cityRef: input.novaPoshta.cityRef,
            warehouse: input.novaPoshta.warehouse, warehouseRef: input.novaPoshta.warehouseRef,
          }
        : { pickupAddress: settings.pickup.address, pickupInstructions: settings.pickup.instructions }),
    },
  });
}

/** Booking card with lines, assigned units and delivery (for bots / Mini App). */
export async function getBooking(bookingId: string) {
  return getPrisma().booking.findUnique({
    where: { id: bookingId },
    include: {
      items: {
        where: { isActive: true },
        include: {
          product: { select: { id: true, sku: true, name: true } },
          variant: { select: { id: true, sizeLabel: true } },
          units: { where: { isActive: true }, include: { unit: { select: { id: true, inventoryNumber: true, state: true } } } },
        },
        orderBy: { sortOrder: "asc" },
      },
      delivery: { include: { waybills: { where: { isActive: true } } } },
    },
  });
}
