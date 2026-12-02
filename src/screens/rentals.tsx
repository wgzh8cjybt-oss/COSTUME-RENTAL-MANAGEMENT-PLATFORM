"use client";

import Link from "next/link";
import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { useFetch } from "@/client/use-fetch";
import { useApp } from "@/client/app-context";
import { formatDate, formatDateTime, formatMoney, pick } from "@/client/format";
import { confirmDialog, haptic, openExternal } from "@/client/telegram";
import type { MessageKey } from "@/i18n/dictionaries";
import { hoursList, notificationLabel } from "@/i18n/notification-labels";
import { Button, Card, Chip, EmptyState, ErrorState, Notice, Row, Screen, Section, Skeleton, cx } from "@/ui/kit";
import { BookingStatusBadge, DepositBadge, PaymentBadge } from "@/ui/status";

type Item = { quantity: number; product: { name: unknown; slug: string }; variant: { sizeLabel: string } };
type BookingListItem = {
  id: string; number: string; kind: "RENTAL" | "SALE"; status: string; paymentStatus: string; depositStatus: string; deliveryMethod: string;
  startDate: string; endDate: string; pickupAt: string | null; returnAt: string | null; totalDue: number; saleAmount: number; items: Item[];
};
type BookingDetail = BookingListItem & {
  billableDays: number; rentAmount: number; discountAmount: number; feesAmount: number; deliveryAmount: number | null; depositAmount: number;
  prepaymentAmount: number;
  holdExpiresAt: string | null; returnDeadline: string | null; cancelReason: string | null; canCancel: boolean;
  /** Card payment possible now (monobank, D-064): the «завдаток» due or the rest of the order. */
  cardPayment: { purpose: "PREPAYMENT" | "BALANCE"; amount: number } | null;
  delivery: { method: string; recipientName: string | null; city: string | null; warehouse: string | null; pickupAddress: string | null; pickupInstructions: string | null; waybills: Array<{ direction: string; number: string; trackingStatus: string | null }> } | null;
  statusHistory: Array<{ toStatus: string; createdAt: string }>;
  notifications: Array<{ templateKey: string; status: string; createdAt: string; sentAt: string | null }>;
};

const PAST = ["COMPLETED", "CANCELLED"];
/** Return reminders are scheduled while the costume is with (or on its way to) the customer. */
const BEFORE_RETURN = ["AWAITING_PAYMENT", "RESERVED", "PREPARING", "READY_TO_SHIP", "SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE", "RETURN_EXPECTED"];

function useNeedsTelegram() {
  const { inTelegram, t } = useApp();
  return inTelegram ? null : <Notice tone="warn">{t("error.UNAUTHENTICATED")}</Notice>;
}

function period(b: BookingListItem) {
  return b.pickupAt && b.returnAt ? `${formatDateTime(b.pickupAt)} – ${formatDateTime(b.returnAt)}` : `${formatDate(b.startDate)} – ${formatDate(b.endDate)}`;
}

/** A purchase (D-066): when it is handed over — the pickup time or the day the parcel arrives. */
function handover(b: BookingListItem, agreed: string) {
  if (b.pickupAt) return formatDateTime(b.pickupAt);
  // Picked up without a chosen time (D-090): agreed together with the pickup address.
  return b.deliveryMethod === "PICKUP" ? agreed : formatDate(b.startDate);
}

function KindLabel({ kind }: { kind: "RENTAL" | "SALE" }) {
  const { t } = useApp();
  return (
    <span className={cx("rounded-full px-2 py-0.5 text-[11px] font-semibold", kind === "SALE" ? "bg-ok/15 text-ok" : "bg-accent-soft text-accent")}>
      {t(kind === "SALE" ? "rental.kindSale" : "rental.kindRental")}
    </span>
  );
}

export function RentalsScreen() {
  const { t, locale, inTelegram } = useApp();
  const [tab, setTab] = useState<"current" | "past">("current");
  const query = useFetch<{ bookings: BookingListItem[] }>(inTelegram ? "/api/me/bookings" : null);
  const list = query.data?.bookings ?? null;
  const error = query.error ?? null;
  const load = query.reload;
  const needsTelegram = useNeedsTelegram();

  const shown = list?.filter((b) => (tab === "past" ? PAST.includes(b.status) : !PAST.includes(b.status)));
  return (
    <Screen title={t("rentals.title")}>
      {needsTelegram}
      {inTelegram && (
        <>
          <div className="mb-4 flex gap-2">
            <Chip active={tab === "current"} onClick={() => setTab("current")}>{t("rentals.current")}</Chip>
            <Chip active={tab === "past"} onClick={() => setTab("past")}>{t("rentals.past")}</Chip>
          </div>
          {error && <ErrorState text={t(`error.${error.code}` as MessageKey) ?? undefined} onRetry={load} />}
          {!error && !list && <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-28" />)}</div>}
          {shown?.length === 0 && <EmptyState title={t("rentals.empty")} text={t("rentals.emptyText")} />}
          <ul className="space-y-3">
            {shown?.map((b) => (
              <li key={b.id}>
                <Link href={`/rentals/${b.id}`} className="block rounded-3xl bg-section p-4 active:scale-[0.99]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 font-bold">{b.number} <KindLabel kind={b.kind} /></span>
                    <BookingStatusBadge status={b.status} />
                  </div>
                  <p className="mt-1 truncate text-sm">{b.items.map((i) => pick(i.product.name, locale)).join(", ")}</p>
                  <p className="mt-1 text-sm text-hint">{b.kind === "SALE" ? `${t("rental.handover")}: ${handover(b, t("rental.handoverAgreed"))}` : period(b)}</p>
                  <div className="mt-2 flex items-center justify-between">
                    <PaymentBadge status={b.paymentStatus} />
                    <span className="font-semibold tabular-nums">{formatMoney(b.totalDue)}</span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </Screen>
  );
}

export function RentalScreen({ id }: { id: string }) {
  const { t, locale, inTelegram, settings } = useApp();
  const query = useFetch<{ booking: BookingDetail }>(inTelegram ? `/api/me/bookings/${id}` : null);
  const b = query.data?.booking ?? null;
  const error = query.error ?? null;
  const load = query.reload;
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const needsTelegram = useNeedsTelegram();

  const sale = b?.kind === "SALE";
  const cancel = async () => {
    if (!(await confirmDialog(t(sale ? "rental.cancelOrderConfirm" : "rental.cancelConfirm")))) return;
    setCancelling(true);
    try {
      await api.post(`/api/me/bookings/${id}/cancel`, { reason: t("rental.cancelReason") });
      haptic("success");
      setNotice(t(sale ? "rental.orderCancelled" : "rental.cancelled"));
      load();
    } catch (e) {
      haptic("error");
      setNotice(t(`error.${(e as ApiError).code}` as MessageKey));
    } finally {
      setCancelling(false);
    }
  };

  const out = b?.delivery?.waybills.find((w) => w.direction === "OUTBOUND");
  const back = b?.delivery?.waybills.find((w) => w.direction === "RETURN");
  return (
    <Screen title={b?.number ?? " "} back>
      {needsTelegram}
      {error && <ErrorState text={error.code === "NOT_FOUND" ? t("error.NOT_FOUND") : undefined} onRetry={load} />}
      {inTelegram && !b && !error && <Skeleton className="h-64" />}
      {b && (
        <div className="space-y-5">
          {notice && <Notice>{notice}</Notice>}
          <Card className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <KindLabel kind={b.kind} />
              <BookingStatusBadge status={b.status} />
              <PaymentBadge status={b.paymentStatus} />
              {!sale && <DepositBadge status={b.depositStatus} />}
            </div>
            {b.holdExpiresAt && b.paymentStatus === "UNPAID" && (
              <Notice tone="warn">{t("success.hold")} {formatDateTime(b.holdExpiresAt)} — {t("success.holdText")}</Notice>
            )}
          </Card>

          <Section title={t("rental.items")}>
            <Card>
              {b.items.map((i, k) => (
                <Row key={k} label={`${pick(i.product.name, locale)} · ${i.variant.sizeLabel}`} value={`× ${i.quantity}`} />
              ))}
            </Card>
          </Section>

          <Section title={t(sale ? "rental.handover" : "rental.dates")}>
            <Card>
              {sale ? (
                <p>{handover(b, t("rental.handoverAgreed"))}</p>
              ) : (
                <>
                  <p>{period(b)}</p>
                  <p className="text-sm text-hint">{b.billableDays} {t("common.days")}</p>
                </>
              )}
            </Card>
          </Section>

          <Section title={t("rental.method")}>
            <Card className="space-y-1">
              {b.deliveryMethod === "PICKUP" ? (
                <>
                  <p className="font-medium">{t("cart.pickup")}</p>
                  {b.delivery?.method === "PICKUP" && (b.delivery.pickupAddress
                    ? <Row label={t("rental.address")} value={b.delivery.pickupAddress} />
                    : <Row label={t("rental.address")} value={<span className="text-hint">{t("rental.addressLater")}</span>} />)}
                  {b.delivery?.pickupInstructions && <p className="text-sm text-hint">{b.delivery.pickupInstructions}</p>}
                </>
              ) : (
                <>
                  <p className="font-medium">{t("cart.novaPoshta")}</p>
                  <p className="text-sm text-hint">{[b.delivery?.recipientName, b.delivery?.city, b.delivery?.warehouse].filter(Boolean).join(", ")}</p>
                  {out && <Row label={t("rental.ttnOut")} value={out.number} />}
                  {back && <Row label={t("rental.ttnBack")} value={back.number} />}
                </>
              )}
            </Card>
          </Section>

          <Section title={t("rental.money")}>
            <Card>
              {sale ? (
                <Row label={t("cart.purchase")} value={formatMoney(b.saleAmount)} />
              ) : (
                <Row label={t("cart.rent")} value={formatMoney(b.rentAmount)} />
              )}
              {b.feesAmount > 0 && <Row label={t("cart.fees")} value={formatMoney(b.feesAmount)} />}
              <Row label={t("cart.delivery")} value={b.deliveryAmount === null ? t("cart.deliveryTariff") : b.deliveryMethod === "PICKUP" ? t("cart.deliveryPickup") : formatMoney(b.deliveryAmount)} />
              {!sale && <Row label={t("common.deposit")} value={formatMoney(b.depositAmount)} />}
              {b.prepaymentAmount > 0 && <Row label={t("rental.prepayment")} value={formatMoney(b.prepaymentAmount)} />}
              <div className="my-2 border-t border-line" />
              <Row label={t("common.total")} value={formatMoney(b.totalDue)} strong />
            </Card>
          </Section>

          {b.cardPayment && <CardPayment bookingId={b.id} due={b.cardPayment} />}

          {!sale && BEFORE_RETURN.includes(b.status) && (
            <Section title={t("rental.reminders")}>
              <Card className="space-y-1">
                {b.returnDeadline && <Row label={t("rental.returnBy")} value={formatDateTime(b.returnDeadline)} strong />}
                <p className="text-sm text-hint">
                  {settings && settings.reminders.length > 0
                    ? t("rental.remindersText").replace("{hours}", hoursList([...settings.reminders].sort((x, y) => y - x), locale))
                    : t("rental.remindersOff")}
                </p>
              </Card>
            </Section>
          )}

          <Section title={t("rental.notifications")}>
            <Card>
              {b.notifications.filter((n) => n.status === "SENT").length === 0 ? (
                <p className="text-sm text-hint">{t("rental.noNotifications")}</p>
              ) : (
                b.notifications
                  .filter((n) => n.status === "SENT")
                  .map((n, k) => (
                    <Row key={k} label={notificationLabel(n.templateKey, locale)} value={<span className="text-sm text-hint">{formatDateTime(n.sentAt ?? n.createdAt)}</span>} />
                  ))
              )}
            </Card>
          </Section>

          <Section title={t("rental.history")}>
            <Card>
              {b.statusHistory.map((h, k) => (
                <Row key={k} label={t(`status.${h.toStatus}` as MessageKey)} value={<span className="text-sm text-hint">{formatDateTime(h.createdAt)}</span>} />
              ))}
            </Card>
          </Section>

          {b.canCancel ? (
            <Button variant="danger" block onClick={cancel} loading={cancelling}>{t(sale ? "rental.cancelOrder" : "rental.cancel")}</Button>
          ) : (
            BEFORE_RETURN.includes(b.status) && <Notice>{t("rental.cancelHint")}</Notice>
          )}
        </div>
      )}
    </Screen>
  );
}

/** «Сплатити карткою» (D-064): the server makes a monobank invoice for what is due now and returns its page. */
function CardPayment({ bookingId, due }: { bookingId: string; due: { purpose: "PREPAYMENT" | "BALANCE"; amount: number } }) {
  const { t } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const pay = async () => {
    setBusy(true);
    setError(false);
    try {
      const res = await api.post<{ pageUrl: string }>(`/api/me/bookings/${bookingId}/pay`, {});
      haptic("light");
      openExternal(res.pageUrl);
    } catch {
      haptic("error");
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section>
      <Card className="space-y-2">
        <Button block loading={busy} onClick={pay}>
          {due.purpose === "PREPAYMENT" ? t("rental.payPrepayment") : t("rental.payRest")} — {formatMoney(due.amount)}
        </Button>
        <p className="text-xs text-hint">{t("rental.payNote")}</p>
        {error && <Notice tone="danger">{t("rental.payError")}</Notice>}
      </Card>
    </Section>
  );
}
