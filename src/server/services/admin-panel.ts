import { z } from "zod";
import type { BookingStatus } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { authorize, hasPermission, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { getAdminBooking } from "./admin-queries";
import { cancelBooking, changeBookingPrices, transitionBooking } from "./booking";
import { manualPricesOf } from "./booking/changes";
import { canTransition, isControlledTransition, PRE_HANDOVER } from "./booking/status";
import { addWaybill, saveWaybillCard, setParcelDetails, updatePickupDetails } from "./delivery";
import { prepaymentDue, recordDepositReceived, recordPayment, recordPrepayment, refundDeposit, withholdDeposit } from "./ledger";
import { inspectUnit } from "./returns";
import { cancelWaybillViaApi, createWaybillViaApi, npPrintLink } from "./nova-poshta";
import { getSettings } from "./settings";
import { buildWaybillDraft, WAYBILL_DRAFT_SELECT } from "./waybill-draft";
import { confirmHandover, getHandoverPlan, listBookingChecks } from "./handover-control";
import { depositVerdict } from "./deposit-after-check";
import { novaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";

/**
 * Owner / staff panel: booking card with the actions this person may perform (D-057).
 * Every action calls the same services as the admin bot — no duplicated business rules.
 */
const PANEL_TRANSITIONS: BookingStatus[] = [
  "AWAITING_PAYMENT", "RESERVED", "PREPARING", "READY_TO_SHIP", "SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER",
  "RENTAL_ACTIVE", "RETURN_EXPECTED", "RETURN_SHIPPED", "RETURNED",
  // Purchases only (D-066): «Видано покупцю» / «Доставлено» completes the sale; rentals complete after inspection.
  "COMPLETED",
];

export async function getPanelBooking(actor: Actor, bookingId: string) {
  const data = await getAdminBooking(actor, parseInput(z.uuid(), bookingId));
  if (!data) throw new DomainError("NOT_FOUND", "Booking not found");
  const { booking: b, balances, canSeeFinance, linked } = data;
  const settings = await getSettings();
  const inspected = new Set(b.inspections.map((i) => i.unitId));
  const notifications = await getPrisma().notification.findMany({
    where: { bookingId: b.id, channel: "TELEGRAM_CLIENT_BOT" },
    select: { templateKey: true, status: true, createdAt: true, sentAt: true },
    orderBy: { createdAt: "asc" },
  });
  const status = b.status;
  const open = status !== "CANCELLED" && status !== "COMPLETED";
  const sale = b.kind === "SALE";
  return {
    booking: b,
    /** The other order from the same cart: hand them over together (D-066). */
    linked,
    balances: canSeeFinance ? balances : null,
    actions: {
      // «Видано» / «Відправлено» is not a plain button: it goes through the check below (D-092).
      transitions: PANEL_TRANSITIONS.filter(
        (s) => s !== status && (sale || s !== "COMPLETED") && canTransition(status, s, b.deliveryMethod, b.kind) && !isControlledTransition(b, s),
      ),
      /** After the return check (D-096): return the «завдаток» if all is fine, keep it for damage — finance only. */
      depositDecision: !sale && (status === "COMPLETED" || status === "INSPECTION") && hasPermission(actor, Permission.FINANCE) && balances.depositHeld > 0
        ? await depositVerdict(getPrisma(), b.id)
        : null,
      /** The hand-over / shipment check (D-092): which pieces, the TTN and the recipient to compare with. */
      handover: hasPermission(actor, Permission.BOOKINGS_MANAGE) ? await getHandoverPlan(b.id) : null,
      canCancel: canTransition(status, "CANCELLED", b.deliveryMethod, b.kind),
      money: hasPermission(actor, Permission.PAYMENTS_RECORD) && status !== "CANCELLED",
      finance: hasPermission(actor, Permission.FINANCE),
      /** Change the rent / deposit of this order by hand (D-061). */
      prices: open && hasPermission(actor, Permission.FINANCE),
      waybill: open && b.deliveryMethod === "NOVA_POSHTA",
      pickupAddress: open && b.deliveryMethod === "PICKUP",
      /** Pickup without an address yet: the customer waits for it (D-084). */
      pickupAddressMissing: b.deliveryMethod === "PICKUP" && !b.delivery?.pickupAddress,
      inspect: (status === "RETURNED" || status === "INSPECTION") && hasPermission(actor, Permission.INVENTORY_MANAGE)
        ? b.items.flatMap((i) => i.units.filter((u) => !inspected.has(u.unit.id)).map((u) => ({
            unitId: u.unit.id, inventoryNumber: u.unit.inventoryNumber, inflatable: i.product.isInflatable,
          })))
        : [],
      manualPrices: manualPricesOf(b.pricingSnapshot),
      suggested: {
        /** «Завдаток» still to be received (D-063). */
        prepayment: prepaymentDue(b.prepaymentAmount, balances),
        payment: Math.max(0, balances.charged - balances.netPaid),
        deposit: Math.max(0, b.depositAmount - balances.depositReceived),
        depositHeld: balances.depositHeld,
      },
    },
    reminders: {
      hours: settings.notifications.returnReminderHours,
      deadline: b.returnDeadline,
      // A purchase never comes back: no return reminders (D-066).
      active: !sale && (["SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED"].includes(status) ||
        PRE_HANDOVER.includes(status) || status === "PREPARING" || status === "READY_TO_SHIP"),
    },
    notifications,
    /** Checks of this order (D-092): who handed it over / sent it and when, and any failed tries. */
    checks: await listBookingChecks(b.id),
    /** Everything for the Nova Poshta waybill, to copy into the NP app now / send via the API later (D-069). */
    waybillDraft: open && b.deliveryMethod === "NOVA_POSHTA" ? buildWaybillDraft(b, settings.novaPoshta, balances, novaPoshtaApiStatus(settings.novaPoshta)) : null,
  };
}

const money = z.object({ amount: z.int().positive(), idempotencyKey: z.string().min(8).max(100) });
const method = z.enum(["CASH", "CARD_TRANSFER", "OTHER"]);

export const panelAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), to: z.enum(PANEL_TRANSITIONS as [BookingStatus, ...BookingStatus[]]) }),
  /** «Видано» / «Відправлено» with the check (D-092). */
  z.object({
    type: z.literal("handover"),
    unitNumbers: z.array(z.string().max(60)).max(60),
    waybillNumber: z.string().max(40).optional(),
    phoneLast4: z.string().max(12).optional(),
    customerCheck: z.string().max(40).optional(),
  }),
  z.object({ type: z.literal("cancel"), reason: z.string().trim().min(2).max(500) }),
  money.extend({ type: z.literal("payment"), method }),
  money.extend({ type: z.literal("deposit"), method }),
  money.extend({ type: z.literal("prepayment"), method }),
  money.extend({ type: z.literal("depositRefund"), method }),
  money.extend({ type: z.literal("depositWithhold"), reason: z.string().trim().min(3).max(500) }),
  z.object({ type: z.literal("waybill"), direction: z.enum(["OUTBOUND", "RETURN"]), number: z.string() }),
  /** Parcel weight (grams) and seats, typed when packing (D-072). */
  z.object({ type: z.literal("parcel"), weightG: z.int(), seats: z.int() }),
  /** The whole TTN card (D-074): recipient, description, declared value, payer, send date, weight, seats. */
  z.object({
    type: z.literal("waybillCard"),
    recipientName: z.string(), recipientPhone: z.string(), city: z.string(), warehouse: z.string(),
    description: z.string().nullable().optional(), declaredValue: z.int().nullable().optional(),
    payer: z.enum(["RECIPIENT", "SENDER"]).nullable().optional(), sendDate: z.string().nullable().optional(),
    weightG: z.int().nullable().optional(), seats: z.int().nullable().optional(),
    /** Picked from the Nova Poshta list (D-078) and cash on delivery in kopecks (null = none). */
    cityRef: z.string().nullable().optional(), warehouseRef: z.string().nullable().optional(),
    codAmount: z.int().nullable().optional(),
  }),
  /** Create the waybill through the Nova Poshta API after the preview was confirmed (D-078). */
  z.object({ type: z.literal("npCreate"), direction: z.enum(["OUTBOUND", "RETURN"]), idempotencyKey: z.string().min(8).max(100) }),
  /** Cancel a waybill made through the API that Nova Poshta has not received yet. */
  z.object({ type: z.literal("npCancel"), waybillId: z.uuid() }),
  /** A short-lived link to print the waybill (PDF). */
  z.object({ type: z.literal("npPrint"), waybillId: z.uuid() }),
  z.object({ type: z.literal("pickupAddress"), address: z.string() }),
  z.object({
    type: z.literal("prices"),
    rentAmount: z.int().min(0).optional(),
    depositAmount: z.int().min(0).optional(),
    prepaymentAmount: z.int().min(0).optional(),
    /** Purchase only (D-066). */
    saleAmount: z.int().min(0).optional(),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    type: z.literal("inspect"),
    unitId: z.uuid(),
    completenessOk: z.boolean(),
    isDirty: z.boolean(),
    isDamaged: z.boolean(),
    damageDescription: z.string().trim().max(2000).optional(),
    blowerOk: z.boolean().optional(),
    batteryOk: z.boolean().optional(),
    outcome: z.enum(["READY", "CLEANING", "REPAIR", "DAMAGED", "RETIRED"]),
    expectedReadyAt: z.coerce.date().optional(),
  }),
]);
export type PanelAction = z.input<typeof panelAction>;

export async function performPanelAction(actor: Actor, bookingId: string, raw: PanelAction): Promise<{ note?: string; link?: string; number?: string }> {
  const a = parseInput(panelAction, raw);
  const id = parseInput(z.uuid(), bookingId);
  switch (a.type) {
    case "status": {
      const current = await getPrisma().booking.findUnique({ where: { id }, select: { status: true, deliveryMethod: true, kind: true } });
      if (current && isControlledTransition(current, a.to)) {
        throw new DomainError("CONTROL_REQUIRED", "Hand-over goes through the check", { to: a.to });
      }
      const res = await transitionBooking(actor, { bookingId: id, to: a.to as Exclude<BookingStatus, "CANCELLED" | "NEW_REQUEST"> });
      return res.penalty ? { note: `penalty:${res.penalty.amount}:${res.penalty.lateDays}` } : {};
    }
    case "handover": {
      const res = await confirmHandover(actor, {
        bookingId: id, unitNumbers: a.unitNumbers, waybillNumber: a.waybillNumber, phoneLast4: a.phoneLast4, customerCheck: a.customerCheck,
      });
      return res.alreadyDone ? { note: "already_done" } : {};
    }
    case "cancel":
      await cancelBooking(actor, { bookingId: id, reason: a.reason });
      return {};
    case "payment":
      await recordPayment(actor, { bookingId: id, amount: a.amount, method: a.method, idempotencyKey: a.idempotencyKey });
      return {};
    case "deposit":
      await recordDepositReceived(actor, { bookingId: id, amount: a.amount, method: a.method, idempotencyKey: a.idempotencyKey });
      return {};
    case "prepayment":
      await recordPrepayment(actor, { bookingId: id, amount: a.amount, method: a.method, idempotencyKey: a.idempotencyKey });
      return {};
    case "depositRefund":
      await refundDeposit(actor, { bookingId: id, amount: a.amount, method: a.method, idempotencyKey: a.idempotencyKey });
      return {};
    case "depositWithhold":
      await withholdDeposit(actor, { bookingId: id, amount: a.amount, reason: a.reason, idempotencyKey: a.idempotencyKey });
      return {};
    case "waybill":
      await addWaybill(actor, { bookingId: id, direction: a.direction, number: a.number.replace(/\s/g, "") });
      return {};
    case "parcel": {
      const res = await setParcelDetails(actor, { bookingId: id, weightG: a.weightG, seats: a.seats });
      return res.changed ? {} : { note: "unchanged" };
    }
    case "waybillCard": {
      const { type: _t, ...card } = a;
      void _t;
      const res = await saveWaybillCard(actor, { bookingId: id, ...card });
      return res.changed ? {} : { note: "unchanged" };
    }
    case "npCreate": {
      const res = await createWaybillViaApi(actor, { bookingId: id, direction: a.direction, idempotencyKey: a.idempotencyKey });
      return { number: res.number, ...(res.created ? {} : { note: "existing" }) };
    }
    case "npCancel":
      await assertWaybillOf(id, a.waybillId);
      await cancelWaybillViaApi(actor, { waybillId: a.waybillId });
      return {};
    case "npPrint": {
      await assertWaybillOf(id, a.waybillId);
      return { link: (await npPrintLink(actor, { waybillId: a.waybillId })).path };
    }
    case "pickupAddress":
      await updatePickupDetails(actor, { bookingId: id, address: a.address });
      return {};
    case "prices": {
      const res = await changeBookingPrices(actor, {
        bookingId: id, rentAmount: a.rentAmount, depositAmount: a.depositAmount, prepaymentAmount: a.prepaymentAmount,
        saleAmount: a.saleAmount, reason: a.reason,
      });
      return res.changed ? {} : { note: "unchanged" };
    }
    case "inspect": {
      const { type: _t, ...rest } = a;
      void _t;
      const res = await inspectUnit(actor, { bookingId: id, ...rest, damageDescription: rest.damageDescription || undefined });
      return res.completed ? { note: "completed" } : {};
    }
  }
}

/** The waybill must belong to the order the action is about. */
async function assertWaybillOf(bookingId: string, waybillId: string) {
  const w = await getPrisma().novaPoshtaWaybill.findFirst({ where: { id: waybillId, delivery: { bookingId } }, select: { id: true } });
  if (!w) throw new DomainError("NOT_FOUND", "Waybill not found");
}

/** Nova Poshta orders that still have to be sent (no outbound TTN yet). */
const TTN_OPEN: BookingStatus[] = ["NEW_REQUEST", "RESERVED", "AWAITING_PAYMENT", "PREPARING", "READY_TO_SHIP"];
const TTN_SELECT = WAYBILL_DRAFT_SELECT;

/**
 * «📦 ТТН» on the orders tab (D-074, owner 01.12.2026: «готова и заполнена отдельно»): every Nova Poshta order
 * still to be sent, with its TTN card — already filled from the customer's checkout data and the settings —
 * and what it still lacks (usually only weight and seats after packing). Soonest to send first.
 */
export async function listTtnCards(actor: Actor) {
  await authorize(actor, Permission.BOOKINGS_MANAGE, "admin.ttn_list");
  const settings = await getSettings();
  const rows = await getPrisma().booking.findMany({
    where: { deliveryMethod: "NOVA_POSHTA", status: { in: TTN_OPEN }, delivery: { waybills: { none: { isActive: true, direction: "OUTBOUND" } } } },
    select: TTN_SELECT,
    orderBy: [{ startDate: "asc" }, { createdAt: "asc" }],
    take: 100,
  });
  return rows.map((b) => {
    const d = buildWaybillDraft(b, settings.novaPoshta, { charged: 0, netPaid: 0, depositReceived: 0 }, novaPoshtaApiStatus(settings.novaPoshta));
    return {
      id: b.id, number: b.number, kind: b.kind, status: b.status, contactName: b.contactName,
      sendDate: d.sendDate, city: d.recipient.city, warehouse: d.recipient.warehouse, missing: d.missing,
    };
  });
}

/** The TTN card of a customer's latest Nova Poshta order still to be sent — for the client card (D-074). */
export async function customerTtnCard(customerId: string) {
  const settings = await getSettings();
  const b = await getPrisma().booking.findFirst({
    where: { customerId, deliveryMethod: "NOVA_POSHTA", status: { in: [...TTN_OPEN, "SHIPPED_TO_CUSTOMER"] } },
    select: TTN_SELECT,
    orderBy: { createdAt: "desc" },
  });
  if (!b) return null;
  return { bookingId: b.id, number: b.number, draft: buildWaybillDraft(b, settings.novaPoshta, { charged: 0, netPaid: 0, depositReceived: 0 }, novaPoshtaApiStatus(settings.novaPoshta)) };
}
