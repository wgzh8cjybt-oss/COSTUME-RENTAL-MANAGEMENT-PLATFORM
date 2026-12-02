import type { Prisma } from "@/generated/prisma/client";
import type { Tx } from "@/server/db/tx";

/**
 * Notification outbox (SPEC §19). Rows are written in the same transaction as the change
 * that caused them; `dedupeKey` makes enqueueing idempotent. Sending happens in the bots
 * (stage 6A / 5) — until then rows stay PENDING.
 */
export const Template = {
  BOOKING_CONFIRMED: "booking.confirmed",
  /** A purchase order was created (D-066). */
  SALE_CONFIRMED: "sale.confirmed",
  /** The purchase was handed over / delivered (D-066). */
  SALE_COMPLETED: "sale.completed",
  BOOKING_CANCELLED: "booking.cancelled",
  BOOKING_DATES_CHANGED: "booking.dates_changed",
  BOOKING_ITEMS_CHANGED: "booking.items_changed",
  /** The owner changed the rent / deposit of the order by hand (D-061). */
  BOOKING_PRICES_CHANGED: "booking.prices_changed",
  PAYMENT_AWAITED: "payment.awaited",
  PAYMENT_CONFIRMED: "payment.confirmed",
  DEPOSIT_RECEIVED: "deposit.received",
  SHIPPED: "delivery.shipped",
  /** Nova Poshta says the parcel is at the customer's branch / parcel locker (D-078, tracking). */
  PARCEL_ARRIVED: "delivery.arrived",
  DELIVERED: "delivery.delivered",
  /** The return waybill was made through the API (D-078): the customer only hands the parcel in. */
  RETURN_WAYBILL: "delivery.return_waybill",
  RETURN_EXPECTED: "return.expected",
  RETURN_RECEIVED: "return.received",
  DEPOSIT_REFUNDED: "deposit.refunded",
  /** Part or all of the «завдаток» kept after the check (damage), with the reason (D-096). */
  DEPOSIT_WITHHELD: "deposit.withheld",
  OVERDUE: "booking.overdue",
  HOLD_EXPIRED: "booking.hold_expired",
  PICKUP_DETAILS_CHANGED: "pickup.details_changed",
  /** Staff sent the pickup address for the first time (D-084): the customer was told it would come. */
  PICKUP_ADDRESS: "pickup.address",
  RETURN_REMINDER: "return.reminder",
  SUPPORT_REPLY: "support.reply",
  ADMIN_SUPPORT_MESSAGE: "admin.support_message",
  ADMIN_NEW_BOOKING: "admin.new_booking",
  /** A new purchase order (D-066). */
  ADMIN_NEW_SALE: "admin.new_sale",
  ADMIN_UNIT_CONFLICT: "admin.unit_conflict",
  ADMIN_BOOKING_CANCELLED: "admin.booking_cancelled",
  /** A card payment came in through the acquiring (D-064). */
  ADMIN_ONLINE_PAYMENT: "admin.online_payment",
  /** Client bot added to / promoted in / removed from a Telegram group (stage 6C). */
  ADMIN_GROUP_STATUS: "admin.group_status",
  /** A hand-over / shipment check found a wrong costume, TTN or recipient (D-092): owners only. */
  ADMIN_CONTROL_FAILED: "admin.control_failed",
  /** The return check is done (D-096): return the «завдаток», or keep it for damage — owners only. */
  ADMIN_DEPOSIT_DECISION: "admin.deposit_decision",
  /** Broadcast message; text and buttons come from the Broadcast row (stage 6C). */
  BROADCAST: "broadcast",
} as const;
export type TemplateKey = (typeof Template)[keyof typeof Template];

export async function notifyCustomer(
  tx: Tx,
  input: {
    customerId: string;
    bookingId?: string | null;
    template: TemplateKey;
    /** Unique id of the triggering event (e.g. ledger entry id, history id). */
    eventKey: string;
    payload: Prisma.InputJsonValue;
  },
): Promise<void> {
  await tx.notification.createMany({
    data: [
      {
        dedupeKey: `${input.template}:${input.eventKey}`,
        channel: "TELEGRAM_CLIENT_BOT",
        customerId: input.customerId,
        bookingId: input.bookingId ?? null,
        templateKey: input.template,
        payload: input.payload,
      },
    ],
    skipDuplicates: true,
  });
}

/** One notification per active staff member. */
export async function notifyStaff(
  tx: Tx,
  input: {
    bookingId?: string | null; template: TemplateKey; eventKey: string; payload: Prisma.InputJsonValue;
    /** Only these roles (e.g. the owner for control errors, D-092); everyone active by default. */
    roles?: Array<"OWNER" | "STAFF">;
  },
): Promise<void> {
  const staff = await tx.staffUser.findMany({ where: { isActive: true, ...(input.roles ? { role: { in: input.roles } } : {}) }, select: { id: true } });
  if (staff.length === 0) return;
  await tx.notification.createMany({
    data: staff.map((s) => ({
      dedupeKey: `${input.template}:${input.eventKey}:${s.id}`,
      channel: "TELEGRAM_ADMIN_BOT" as const,
      staffUserId: s.id,
      bookingId: input.bookingId ?? null,
      templateKey: input.template,
      payload: input.payload,
    })),
    skipDuplicates: true,
  });
}
