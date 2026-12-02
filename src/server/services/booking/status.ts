import type { BookingKind, BookingStatus, DeliveryMethod } from "@/generated/prisma/enums";
import { DomainError } from "@/server/errors";

/** Allowed booking status transitions (SPEC §14). Anything else is rejected. */
export const BOOKING_TRANSITIONS: Record<BookingStatus, readonly BookingStatus[]> = {
  NEW_REQUEST: ["RESERVED", "CANCELLED"],
  RESERVED: ["AWAITING_PAYMENT", "PREPARING", "CANCELLED"],
  AWAITING_PAYMENT: ["RESERVED", "PREPARING", "CANCELLED"],
  PREPARING: ["READY_TO_SHIP", "CANCELLED"],
  READY_TO_SHIP: ["SHIPPED_TO_CUSTOMER", "RENTAL_ACTIVE", "CANCELLED"],
  SHIPPED_TO_CUSTOMER: ["DELIVERED_TO_CUSTOMER"],
  DELIVERED_TO_CUSTOMER: ["RENTAL_ACTIVE", "RETURN_EXPECTED", "OVERDUE"],
  RENTAL_ACTIVE: ["RETURN_EXPECTED", "RETURN_SHIPPED", "RETURNED", "OVERDUE"],
  RETURN_EXPECTED: ["RETURN_SHIPPED", "RETURNED", "OVERDUE"],
  OVERDUE: ["RETURN_SHIPPED", "RETURNED"],
  RETURN_SHIPPED: ["RETURNED"],
  RETURNED: ["INSPECTION"],
  INSPECTION: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
};

/**
 * A purchase (D-066): reserved → (awaiting payment) → preparing → ready → [Nova Poshta: shipped] →
 * completed. Completing it hands the units over for good (they become SOLD). Nothing comes back.
 */
export const SALE_TRANSITIONS: Record<BookingStatus, readonly BookingStatus[]> = {
  NEW_REQUEST: ["RESERVED", "CANCELLED"],
  RESERVED: ["AWAITING_PAYMENT", "PREPARING", "CANCELLED"],
  AWAITING_PAYMENT: ["RESERVED", "PREPARING", "CANCELLED"],
  PREPARING: ["READY_TO_SHIP", "CANCELLED"],
  READY_TO_SHIP: ["SHIPPED_TO_CUSTOMER", "COMPLETED", "CANCELLED"],
  SHIPPED_TO_CUSTOMER: ["COMPLETED"],
  DELIVERED_TO_CUSTOMER: [],
  RENTAL_ACTIVE: [],
  RETURN_EXPECTED: [],
  OVERDUE: [],
  RETURN_SHIPPED: [],
  RETURNED: [],
  INSPECTION: [],
  COMPLETED: [],
  CANCELLED: [],
};

const NOVA_POSHTA_ONLY: readonly BookingStatus[] = ["SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RETURN_SHIPPED"];

/** Before hand-over: units may still be swapped and the booking freely changed. */
export const PRE_HANDOVER: readonly BookingStatus[] = ["NEW_REQUEST", "RESERVED", "AWAITING_PAYMENT"];
/** Units physically set aside but not yet handed over. */
export const PREPARED: readonly BookingStatus[] = ["PREPARING", "READY_TO_SHIP"];
/** Units are with the customer (or in transit to them). */
export const OUT_WITH_CUSTOMER: readonly BookingStatus[] = [
  "SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED", "OVERDUE",
];
/** Statuses whose unit allocations still block the calendar. */
export const ACTIVE_STATUSES: readonly BookingStatus[] = [
  ...PRE_HANDOVER, ...PREPARED, ...OUT_WITH_CUSTOMER, "RETURN_SHIPPED", "RETURNED", "INSPECTION",
];

export function canTransition(from: BookingStatus, to: BookingStatus, method: DeliveryMethod, kind: BookingKind = "RENTAL"): boolean {
  const table = kind === "SALE" ? SALE_TRANSITIONS : BOOKING_TRANSITIONS;
  if (!table[from].includes(to)) return false;
  if (method === "PICKUP" && NOVA_POSHTA_ONLY.includes(to)) return false;
  if (method === "NOVA_POSHTA" && from === "READY_TO_SHIP" && (to === "RENTAL_ACTIVE" || to === "COMPLETED")) return false;
  return true;
}

export function assertTransition(from: BookingStatus, to: BookingStatus, method: DeliveryMethod, kind: BookingKind = "RENTAL"): void {
  if (!canTransition(from, to, method, kind)) {
    throw new DomainError("INVALID_TRANSITION", `Transition ${from} → ${to} is not allowed`, { from, to, method, kind });
  }
}

type Movable = { status: BookingStatus; deliveryMethod: string; kind: string };

/**
 * The step staff confirm with a check (D-092): from «Готово» to the customer (pickup) or to Nova Poshta — the costume
 * numbers, the TTN and the recipient are compared first (services/handover-control.ts).
 */
export function handoverTarget(b: Movable): Exclude<BookingStatus, "CANCELLED" | "NEW_REQUEST"> | null {
  if (b.status !== "READY_TO_SHIP") return null;
  if (b.deliveryMethod === "NOVA_POSHTA") return "SHIPPED_TO_CUSTOMER";
  return b.kind === "SALE" ? "COMPLETED" : "RENTAL_ACTIVE";
}

/** A plain status button must not skip the check (panel and admin bot). */
export function isControlledTransition(b: Movable, to: BookingStatus): boolean {
  return handoverTarget(b) === to;
}
