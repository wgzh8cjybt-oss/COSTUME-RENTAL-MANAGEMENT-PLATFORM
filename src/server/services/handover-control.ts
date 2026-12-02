import { z } from "zod";
import type { BookingStatus } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
import type { Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import type { HandoverProblem } from "@/i18n/handover-problems";
import { audit } from "./audit";
import { transitionInTx } from "./booking/lifecycle";
import { notifyStaff, Template } from "./notifications";
import { handoverTarget } from "./booking/status";

/**
 * Hand-over control (owner 02.12.2026, D-092): «должно быть подтверждение, что он отдал, или что он отправил новой
 * почтой… контроль, тот ли костюм по той ли ТТНке он отправил, тому ли получателю… все ошибки должен видеть
 * владелец». Before «Видано» / «Відправлено» staff type the numbers from the costume tags and, for Nova Poshta, the
 * TTN and the last 4 digits of the recipient's phone from the parcel label. Everything matches → the hand-over
 * happens and the check is kept as the confirmation (who, when). Something does not → nothing is handed over, the
 * check is kept and the owner gets a message in the admin bot and a line in the panel.
 */

export { handoverTarget, isControlledTransition } from "./booking/status";

/** After the hand-over: a repeated tap is answered «already done», nothing is recorded twice. */
const HANDED_OVER: readonly BookingStatus[] = [
  "SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED", "OVERDUE", "RETURN_SHIPPED", "RETURNED", "INSPECTION", "COMPLETED",
];

/** Cyrillic letters that look Latin, as typed on a Ukrainian keyboard: «МОUSE» is MOUSE. */
const LOOKALIKE: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", І: "I", У: "Y", Ї: "I",
};
export function normalizeUnitNumber(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[АВЕКМНОРСТХІУЇ]/g, (c) => LOOKALIKE[c] ?? c)
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, "");
}
const digits = (s: string) => s.replace(/\D/g, "");

export const handoverCheckInput = z.object({
  bookingId: z.uuid(),
  /** What is written on each costume tag, one per piece. */
  unitNumbers: z.array(z.string().max(60)).max(60),
  /** Nova Poshta: the TTN on the parcel label. */
  waybillNumber: z.string().max(40).optional(),
  /** Nova Poshta: the last 4 digits of the recipient's phone on the label. */
  phoneLast4: z.string().max(12).optional(),
  /** Pickup: the order number the customer names (or the last 4 digits of their phone) — the right customer. */
  customerCheck: z.string().max(40).optional(),
});

/** «R-2026-000001», «R2026000001», «000001», «1» or the last 4 digits of the customer's phone. */
function isThisCustomer(typed: string, number: string, phone: string): boolean {
  const t = typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!t) return false;
  if (t === number.toUpperCase().replace(/[^A-Z0-9]/g, "")) return true;
  const tail = number.split("-").at(-1) ?? "";
  if (/^\d+$/.test(t) && /^\d+$/.test(tail) && Number(t) === Number(tail) && t.length <= tail.length) return true;
  return /^\d{4}$/.test(t) && digits(phone).endsWith(t);
}

const BOOKING_FOR_CHECK = {
  items: {
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
    include: {
      product: { select: { name: true } },
      variant: { select: { sizeLabel: true } },
      units: { where: { isActive: true }, include: { unit: { select: { inventoryNumber: true } } } },
    },
  },
  delivery: { include: { waybills: { where: { isActive: true, direction: "OUTBOUND" } } } },
} satisfies Prisma.BookingInclude;

export async function confirmHandover(
  actor: Actor,
  raw: z.input<typeof handoverCheckInput>,
  opts: { now?: Date } = {},
): Promise<{ alreadyDone: boolean; status: BookingStatus; checkId?: string }> {
  const input = parseInput(handoverCheckInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "booking.handover_check");
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const booking = await db.booking.findUnique({ where: { id: input.bookingId }, include: BOOKING_FOR_CHECK });
  if (!booking) throw new DomainError("NOT_FOUND", "Booking not found");
  const target = handoverTarget(booking);
  if (!target) {
    if (HANDED_OVER.includes(booking.status)) return { alreadyDone: true, status: booking.status };
    throw new DomainError("INVALID_TRANSITION", "Mark the order ready first", { from: booking.status, reason: "not_ready" });
  }
  const kind = booking.deliveryMethod === "NOVA_POSHTA" ? ("SHIPMENT" as const) : ("HANDOVER" as const);

  // Costumes: every piece of the order typed once, nothing else.
  const expectedUnits = booking.items.flatMap((i) => i.units.map((u) => u.unit.inventoryNumber));
  const expected = new Map(expectedUnits.map((n) => [normalizeUnitNumber(n), n]));
  const problems: HandoverProblem[] = [];
  const seen = new Set<string>();
  for (const typed of input.unitNumbers.map(normalizeUnitNumber).filter(Boolean)) {
    if (seen.has(typed)) problems.push({ code: "UNIT_REPEATED", entered: typed });
    else if (!expected.has(typed)) problems.push({ code: "UNIT_WRONG", entered: typed });
    seen.add(typed);
  }
  for (const [key, number] of expected) if (!seen.has(key)) problems.push({ code: "UNIT_MISSING", expected: number });

  // Pickup: the person in front of you is this order's customer — they name the order number or phone digits.
  if (kind === "HANDOVER") {
    const typed = (input.customerCheck ?? "").trim();
    if (!typed) problems.push({ code: "CUSTOMER_EMPTY" });
    else if (!isThisCustomer(typed, booking.number, booking.contactPhone)) problems.push({ code: "CUSTOMER_WRONG", entered: typed.slice(0, 20) });
  }

  // Nova Poshta: the label on the parcel is this order's TTN, for this recipient.
  let waybill: string | null = null;
  let phoneLast4: string | null = null;
  if (kind === "SHIPMENT") {
    const outbound = booking.delivery?.waybills[0];
    if (!outbound) throw new DomainError("WAYBILL_REQUIRED", "Add the outbound waybill (TTN) first");
    waybill = digits(outbound.number);
    const typedTtn = digits(input.waybillNumber ?? "");
    if (!typedTtn) problems.push({ code: "WAYBILL_EMPTY" });
    else if (typedTtn !== waybill) problems.push({ code: "WAYBILL_WRONG", entered: typedTtn, expected: waybill });
    phoneLast4 = digits(booking.delivery?.recipientPhone ?? booking.contactPhone).slice(-4);
    const typedPhone = digits(input.phoneLast4 ?? "").slice(-4);
    if (!typedPhone) problems.push({ code: "PHONE_EMPTY" });
    else if (typedPhone !== phoneLast4) problems.push({ code: "PHONE_WRONG", entered: typedPhone });
  }

  const details = {
    target,
    expected: { units: expectedUnits, waybill, phoneLast4 },
    entered: { units: input.unitNumbers, waybill: input.waybillNumber ?? null, phoneLast4: input.phoneLast4 ?? null, customer: input.customerCheck ?? null },
    problems,
  } as Prisma.InputJsonValue;
  const staffId = actor.type === "STAFF" ? actor.staffId : null;

  if (problems.length > 0) {
    const checkId = await withTransaction(async (tx) => {
      const check = await tx.handoverCheck.create({ data: { bookingId: booking.id, staffId, kind, ok: false, details, createdAt: now } });
      const staff = staffId ? await tx.staffUser.findUnique({ where: { id: staffId }, select: { name: true } }) : null;
      await notifyStaff(tx, {
        bookingId: booking.id, template: Template.ADMIN_CONTROL_FAILED, eventKey: check.id, roles: ["OWNER"],
        payload: { number: booking.number, kind, staff: staff?.name ?? null, problems } as Prisma.InputJsonValue,
      });
      await audit(tx, actor, "booking.handover_check_failed", { type: "Booking", id: booking.id }, { checkId: check.id, kind, problems: problems.map((p) => p.code) });
      return check.id;
    });
    throw new DomainError("CONTROL_MISMATCH", "The check found problems: nothing was handed over", { checkId, problems });
  }

  // Everything matches: the hand-over and its confirmation together.
  const checkId = await withTransaction(async (tx) => {
    await transitionInTx(tx, actor, { bookingId: booking.id, to: target, at: now });
    const check = await tx.handoverCheck.create({ data: { bookingId: booking.id, staffId, kind, ok: true, details, createdAt: now } });
    await audit(tx, actor, "booking.handover_check_ok", { type: "Booking", id: booking.id }, { checkId: check.id, kind });
    return check.id;
  });
  return { alreadyDone: false, status: target, checkId };
}

/** What staff see before confirming: which pieces to take, the TTN and the recipient (not the phone digits). */
export function handoverPlan(b: Prisma.BookingGetPayload<{ include: typeof BOOKING_FOR_CHECK }> | null) {
  if (!b) return null;
  const target = handoverTarget(b);
  if (!target) return null;
  const shipment = b.deliveryMethod === "NOVA_POSHTA";
  return {
    kind: shipment ? ("SHIPMENT" as const) : ("HANDOVER" as const),
    target,
    pieces: b.items.flatMap((i) => i.units.map((u) => ({ inventoryNumber: u.unit.inventoryNumber, name: i.product.name, sizeLabel: i.variant.sizeLabel }))),
    waybill: shipment ? (b.delivery?.waybills[0]?.number ?? null) : null,
    recipient: shipment ? (b.delivery?.recipientName ?? b.contactName) : null,
    /** Pickup: who comes for it (the name only — they say the order number or phone digits themselves). */
    customer: shipment ? null : b.contactName,
  };
}

export async function getHandoverPlan(bookingId: string) {
  return handoverPlan(await getPrisma().booking.findUnique({ where: { id: bookingId }, include: BOOKING_FOR_CHECK }));
}

/** The checks of one order, newest first: the confirmation «who handed over, when» and any failed tries. */
export async function listBookingChecks(bookingId: string) {
  const rows = await getPrisma().handoverCheck.findMany({
    where: { bookingId },
    orderBy: { createdAt: "desc" },
    include: { staff: { select: { name: true } } },
  });
  return rows.map((r) => ({
    id: r.id, kind: r.kind, ok: r.ok, staff: r.staff?.name ?? null, createdAt: r.createdAt, reviewedAt: r.reviewedAt,
    problems: ((r.details as { problems?: HandoverProblem[] }).problems ?? []),
  }));
}

/** The owner's list (D-092): failed checks not looked at yet, then the last reviewed ones. */
export async function listHandoverProblems(actor: Actor, opts: { limit?: number } = {}) {
  await authorize(actor, Permission.STAFF_MANAGE, "booking.handover_problems");
  const rows = await getPrisma().handoverCheck.findMany({
    where: { ok: false },
    orderBy: [{ reviewedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
    take: opts.limit ?? 30,
    include: { staff: { select: { name: true } }, booking: { select: { id: true, number: true } } },
  });
  return rows.map((r) => ({
    id: r.id, kind: r.kind, bookingId: r.booking.id, number: r.booking.number, staff: r.staff?.name ?? null,
    createdAt: r.createdAt, reviewedAt: r.reviewedAt, problems: ((r.details as { problems?: HandoverProblem[] }).problems ?? []),
  }));
}

/** «Переглянуто»: the owner has seen the failed check; it stays in the history. */
export async function reviewHandoverProblem(actor: Actor, raw: { checkId: string }, now = new Date()) {
  const { checkId } = parseInput(z.object({ checkId: z.uuid() }), raw);
  await authorize(actor, Permission.STAFF_MANAGE, "booking.handover_review");
  const db = getPrisma();
  const res = await db.handoverCheck.updateMany({
    where: { id: checkId, ok: false, reviewedAt: null },
    data: { reviewedAt: now, reviewedById: actor.type === "STAFF" ? actor.staffId : null },
  });
  if (res.count === 1) await audit(db, actor, "booking.handover_reviewed", { type: "HandoverCheck", id: checkId });
  return { reviewed: res.count === 1 };
}
