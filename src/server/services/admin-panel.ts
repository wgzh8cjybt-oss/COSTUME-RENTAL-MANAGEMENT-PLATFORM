import { z } from "zod";
import type { BookingStatus } from "@/generated/prisma/enums";
import { getPrisma } from "@/server/db/client";
import type { Actor } from "@/server/auth/actor";
import { hasPermission, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { getAdminBooking } from "./admin-queries";
import { cancelBooking, changeBookingPrices, transitionBooking } from "./booking";
import { manualPricesOf } from "./booking/changes";
import { canTransition, PRE_HANDOVER } from "./booking/status";
import { addWaybill, saveWaybillCard, setParcelDetails, updatePickupDetails } from "./delivery";
import { prepaymentDue, recordDepositReceived, recordPayment, recordPrepayment, refundDeposit, withholdDeposit } from "./ledger";
import { inspectUnit } from "./returns";
import { getSettings } from "./settings";
import { buildWaybillDraft } from "./waybill-draft";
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
      transitions: PANEL_TRANSITIONS.filter(
        (s) => s !== status && (sale || s !== "COMPLETED") && canTransition(status, s, b.deliveryMethod, b.kind),
      ),
      canCancel: canTransition(status, "CANCELLED", b.deliveryMethod, b.kind),
      money: hasPermission(actor, Permission.PAYMENTS_RECORD) && status !== "CANCELLED",
      finance: hasPermission(actor, Permission.FINANCE),
      /** Change the rent / deposit of this order by hand (D-061). */
      prices: open && hasPermission(actor, Permission.FINANCE),
      waybill: open && b.deliveryMethod === "NOVA_POSHTA",
      pickupAddress: open && b.deliveryMethod === "PICKUP",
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
    /** Everything for the Nova Poshta waybill, to copy into the NP app now / send via the API later (D-069). */
    waybillDraft: open && b.deliveryMethod === "NOVA_POSHTA" ? buildWaybillDraft(b, settings.novaPoshta, balances, novaPoshtaApiStatus()) : null,
  };
}

const money = z.object({ amount: z.int().positive(), idempotencyKey: z.string().min(8).max(100) });
const method = z.enum(["CASH", "CARD_TRANSFER", "OTHER"]);

export const panelAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), to: z.enum(PANEL_TRANSITIONS as [BookingStatus, ...BookingStatus[]]) }),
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
  }),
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

export async function performPanelAction(actor: Actor, bookingId: string, raw: PanelAction): Promise<{ note?: string }> {
  const a = parseInput(panelAction, raw);
  const id = parseInput(z.uuid(), bookingId);
  switch (a.type) {
    case "status": {
      const res = await transitionBooking(actor, { bookingId: id, to: a.to as Exclude<BookingStatus, "CANCELLED" | "NEW_REQUEST"> });
      return res.penalty ? { note: `penalty:${res.penalty.amount}:${res.penalty.lateDays}` } : {};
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
