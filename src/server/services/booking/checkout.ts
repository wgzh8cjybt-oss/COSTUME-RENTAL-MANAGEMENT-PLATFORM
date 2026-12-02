import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BookingKind } from "@/generated/prisma/enums";
import { addDays, addHours, isLocalDateTime, kyivDateOf, kyivLocalToInstant } from "@/lib/dates";
import { normalizeUaPhone } from "@/lib/phone";
import { getPrisma } from "@/server/db/client";
import { isUniqueViolation, withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError, isDomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { isPickupSlot } from "../pickup-schedule";
import type { RentalPeriod } from "../pricing";
import { getSettings, requireBookingRules, type BookingRules } from "../settings";
import { bookingLinesSchema, createBookingInput, createRentalInTx, loadLines, planRental, withRentalAlternatives, type RentalPlan } from "./create";
import { assertForSale, createSaleInTx, type SalePlan } from "./sale";

/**
 * One cart → one checkout (D-066): rentals («Забронювати») and purchases («Купити») can be ordered
 * together. They become two orders (a rental and a purchase) created in ONE transaction: both or
 * neither. The same cart sent again (same idempotency key) returns what was created the first time.
 * A purchase is handed over together with the rental (same pickup time / same parcel); a purchase alone
 * gets its own pickup time or is sent by Nova Poshta.
 */
const localDateTime = z.string().refine(isLocalDateTime, "Expected YYYY-MM-DDTHH:mm (Europe/Kyiv)");
const phone = z.string().transform((v, ctx) => {
  const n = normalizeUaPhone(v);
  if (!n) {
    ctx.addIssue({ code: "custom", message: "Expected a Ukrainian phone number (+380…)" });
    return z.NEVER;
  }
  return n;
});
const lines = z.array(z.object({ variantId: z.uuid(), quantity: z.int().min(1).max(20) })).max(30);

export const checkoutInput = z
  .object({
    customerId: z.uuid().optional(),
    idempotencyKey: z.string().min(8).max(90),
    source: z.enum(["MINI_APP", "CLIENT_BOT", "ADMIN"]).default("MINI_APP"),
    deliveryMethod: z.enum(["PICKUP", "NOVA_POSHTA"]),
    /** Rental period (when the cart has rentals), as for «Забронювати». */
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    pickupAt: localDateTime.optional(),
    returnAt: localDateTime.optional(),
    /**
     * Purchases only, pickup: when the customer comes for them (Kyiv local time). Optional: the Mini App asks no
     * dates for a purchase (owner 02.12.2026, D-090) — staff agree the day and time with the pickup address.
     */
    handoverAt: localDateTime.optional(),
    rentalItems: lines.default([]),
    purchaseItems: lines.default([]),
    contactName: z.string().trim().min(2).max(120),
    contactPhone: phone,
    comment: z.string().trim().max(1000).optional(),
    locale: z.enum(["uk", "ru"]).default("uk"),
    novaPoshta: createBookingInput.shape.novaPoshta,
  })
  .superRefine((v, ctx) => {
    if (v.rentalItems.length === 0 && v.purchaseItems.length === 0) {
      ctx.addIssue({ code: "custom", message: "The cart is empty", path: ["rentalItems"] });
    }
    if (v.deliveryMethod === "NOVA_POSHTA" && !v.novaPoshta) {
      ctx.addIssue({ code: "custom", message: "Recipient data is required", path: ["novaPoshta"] });
    }
  });
export type CheckoutInput = z.input<typeof checkoutInput>;

export type CheckoutResult = { orders: Array<{ bookingId: string; number: string; kind: BookingKind }>; replayed: boolean };

/** When a purchase is handed over: with the rental, or at its own pickup time / by Nova Poshta. */
function purchaseHandover(
  input: z.infer<typeof checkoutInput>,
  rental: RentalPeriod | null,
  rules: BookingRules,
  pickup: Parameters<typeof isPickupSlot>[0],
  actor: Actor,
  now: Date,
): SalePlan["handover"] {
  if (rental) {
    return rental.method === "PICKUP" ? { date: rental.startDate, at: rental.pickupAt } : { date: rental.startDate, at: null };
  }
  if (input.deliveryMethod === "NOVA_POSHTA") {
    // Sent as soon as possible: the parcel arrives after the usual transit time.
    return { date: addDays(kyivDateOf(now), rules.outboundTransitDays), at: null };
  }
  // No time chosen (D-090): from today, the exact time is agreed with the customer with the pickup address.
  if (!input.handoverAt) return { date: kyivDateOf(now), at: null };
  const at = kyivLocalToInstant(input.handoverAt);
  if (actor.type === "CUSTOMER" && !isPickupSlot(pickup, at)) {
    throw new DomainError("VALIDATION", "Choose a time from the pickup schedule", [{ path: "handoverAt", message: "PICKUP_SLOT_INVALID", code: "custom" }]);
  }
  if (addHours(at, -rules.bufferBeforeHours) < now) throw new DomainError("TOO_SOON", "Not enough time to prepare the costume");
  return { date: kyivDateOf(at), at };
}

export async function checkout(actor: Actor, raw: CheckoutInput, opts: { now?: Date } = {}): Promise<CheckoutResult> {
  const input = parseInput(checkoutInput, raw);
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
  const saleKey = `${input.idempotencyKey}:sale`;
  const replay = async (): Promise<CheckoutResult | null> => {
    const found = await db.booking.findMany({
      where: { customerId, idempotencyKey: { in: [input.idempotencyKey, saleKey] } },
      select: { id: true, number: true, kind: true },
      orderBy: { kind: "asc" },
    });
    return found.length ? { orders: found.map((b) => ({ bookingId: b.id, number: b.number, kind: b.kind })), replayed: true } : null;
  };
  const before = await replay();
  if (before) return before;

  let rentalPlan: RentalPlan | null = null;
  if (input.rentalItems.length > 0) {
    const rentalInput = parseInput(createBookingInput, {
      customerId: input.customerId, idempotencyKey: input.idempotencyKey, source: input.source, deliveryMethod: input.deliveryMethod,
      startDate: input.startDate, endDate: input.endDate, pickupAt: input.pickupAt, returnAt: input.returnAt, items: input.rentalItems,
      contactName: input.contactName, contactPhone: input.contactPhone, comment: input.comment, locale: input.locale, novaPoshta: input.novaPoshta,
    });
    rentalPlan = await planRental(db, actor, rentalInput, customerId, now);
  }
  let salePlan: SalePlan | null = null;
  if (input.purchaseItems.length > 0) {
    const settings = rentalPlan?.settings ?? (await getSettings(db));
    const rules = requireBookingRules(settings, input.deliveryMethod);
    const saleLines = await loadLines(db, parseInput(bookingLinesSchema, input.purchaseItems), { publishedOnly: actor.type === "CUSTOMER" });
    assertForSale(saleLines);
    salePlan = {
      customerId, lines: saleLines, settings, now, idempotencyKey: saleKey, checkoutGroupId: null, source: input.source,
      deliveryMethod: input.deliveryMethod, handover: purchaseHandover(input, rentalPlan?.period ?? null, rules, settings.pickup, actor, now),
      contactName: input.contactName, contactPhone: input.contactPhone, comment: input.comment, locale: input.locale, novaPoshta: input.novaPoshta,
    };
  }
  const groupId = rentalPlan && salePlan ? randomUUID() : null;

  try {
    return await withTransaction(async (tx) => {
      const orders: CheckoutResult["orders"] = [];
      if (rentalPlan) {
        const r = await createRentalInTx(tx, actor, { ...rentalPlan, checkoutGroupId: groupId });
        orders.push({ bookingId: r.bookingId, number: r.number, kind: "RENTAL" });
      }
      if (salePlan) {
        const s = await createSaleInTx(tx, actor, { ...salePlan, checkoutGroupId: groupId });
        orders.push({ bookingId: s.bookingId, number: s.number, kind: "SALE" });
      }
      return { orders, replayed: false };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // The same cart sent twice at once: return what the first submit created.
      const winner = await replay();
      if (winner) return winner;
    }
    // Rental part unavailable: offer other sizes / dates / similar costumes, as for «Забронювати».
    if (isDomainError(error, "UNAVAILABLE") && rentalPlan && (error.details as { lines?: unknown })?.lines) {
      throw await withRentalAlternatives(db, rentalPlan, error);
    }
    throw error;
  }
}
