"use client";

import { useApp } from "@/client/app-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { Badge } from "./kit";

const BOOKING_TONE: Record<string, "neutral" | "ok" | "warn" | "danger" | "accent"> = {
  RESERVED: "ok", AWAITING_PAYMENT: "warn", OVERDUE: "danger", CANCELLED: "neutral", COMPLETED: "neutral",
};

export function BookingStatusBadge({ status }: { status: string }) {
  const { t } = useApp();
  return <Badge tone={BOOKING_TONE[status] ?? "accent"}>{t(`status.${status}` as MessageKey)}</Badge>;
}

export function PaymentBadge({ status }: { status: string }) {
  const { t } = useApp();
  return <Badge tone={status === "PAID" ? "ok" : status === "UNPAID" ? "warn" : "neutral"}>{t(`payment.${status}` as MessageKey)}</Badge>;
}

export function DepositBadge({ status }: { status: string }) {
  const { t } = useApp();
  return <Badge tone={status === "WITHHELD" ? "danger" : status === "PAID" ? "ok" : "neutral"}>{t(`deposit.${status}` as MessageKey)}</Badge>;
}
