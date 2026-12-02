"use client";

import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { api, ApiError } from "@/client/api";
import { useApp } from "@/client/app-context";
import { useCart, type CartItem } from "@/client/cart";
import { formatDate, formatDateTime, formatMoney, kyivToday, pick } from "@/client/format";
import { haptic } from "@/client/telegram";
import type { MessageKey } from "@/i18n/dictionaries";
import { normalizeUaPhone } from "@/lib/phone";
import { IconStore, IconTruck, IconX } from "@/ui/icons";
import { BottomBar, Button, Card, Chip, EmptyState, Field, Notice, Row, Screen, Section, Sheet, Stepper, TextArea, TextInput, cx } from "@/ui/kit";
import { RangeCalendar } from "@/ui/range-calendar";
import { BookingStatusBadge, PaymentBadge } from "@/ui/status";

/**
 * Cart (D-066): rentals («Орендувати») and purchases («Купити») together. Dates are asked only for
 * rentals; a purchase alone needs a pickup time (or goes by Nova Poshta). The main button says what
 * will happen — «Забронювати», «Купити» or «Купити й забронювати» — and opens «Ваші дані» (contacts and
 * the Nova Poshta recipient for the TTN). One request creates both orders or neither.
 */
type Quote = {
  billableDays: number; rentSubtotal: number; quantityDiscountAmount?: number; discountPercent: number; discountAmount: number; rentAmount: number;
  feesAmount: number; deliveryAmount: number | null; depositAmount: number; totalDue: number;
  /** «Завдаток» paid when ordering, part of totalDue (D-063). */
  prepaymentAmount?: number;
};
type Alternatives = {
  otherVariants: Array<{ forVariantId: string; variantId: string; sizeLabel: string; dayPrice: number; deposit: number }>;
  otherDates: Array<{ startDate: string; endDate: string }>;
  otherProducts: Array<{ forVariantId: string; slug: string; name: unknown; sizeLabel: string }>;
};
type RentalCheck =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; quote: Quote }
  | { state: "unavailable"; lines: Array<{ variantId: string }>; alternatives: Alternatives | null; quote?: Quote }
  | { state: "error"; code: string };
type PurchaseLine = { variantId: string; requested: number; available: number; salePrice: number | null };
type PurchaseCheck =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; saleAmount: number }
  | { state: "unavailable"; lines: PurchaseLine[] }
  | { state: "error"; code: string };

type OrderCard = { id: string; number: string; kind: "RENTAL" | "SALE"; status: string; paymentStatus: string; totalDue: number; holdExpiresAt: string | null };

function errorKey(e: ApiError): MessageKey {
  const slot = Array.isArray(e.details) && e.details.some((d: { message?: string }) => d?.message === "PICKUP_SLOT_INVALID");
  if (slot) return "error.PICKUP_SLOT_INVALID";
  const key = `error.${e.code}`;
  return ([
    "UNAVAILABLE", "NOT_FOR_SALE", "TOO_SOON", "RENTAL_TOO_SHORT", "RENTAL_TOO_LONG", "SETTINGS_INCOMPLETE", "NOT_CONFIGURED", "UNAUTHENTICATED",
    "VALIDATION", "RATE_LIMITED", "NOT_FOUND",
  ].includes(e.code)
    ? key
    : "common.errorText") as MessageKey;
}

function checkoutKey(signature: string): string {
  // Same cart + period → same idempotency key, so a retried submit never orders twice.
  const store = "checkout-keys";
  try {
    const map = JSON.parse(sessionStorage.getItem(store) ?? "{}") as Record<string, string>;
    if (!map[signature]) {
      map[signature] = crypto.randomUUID();
      sessionStorage.setItem(store, JSON.stringify(map));
    }
    return map[signature];
  } catch {
    return crypto.randomUUID();
  }
}

const lineKey = (i: Pick<CartItem, "mode" | "variantId">) => `${i.mode}:${i.variantId}`;

export function CartScreen() {
  const { t, locale, settings, inTelegram } = useApp();
  const cart = useCart();
  const { items, period } = cart;
  const rentals = useMemo(() => items.filter((i) => i.mode === "RENT"), [items]);
  const purchases = useMemo(() => items.filter((i) => i.mode === "BUY"), [items]);
  const hasRent = rentals.length > 0;
  const hasBuy = purchases.length > 0;
  const [days, setDays] = useState<Record<string, boolean> | undefined>(undefined);
  const [slots, setSlots] = useState<{ start: string[] | null; end: string[] | null }>({ start: null, end: null });
  const [rentalState, setRentalState] = useState<{ key: string; value: RentalCheck } | null>(null);
  const [purchaseState, setPurchaseState] = useState<{ key: string; value: PurchaseCheck } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** Already subscribed to news: the optional checkbox is not shown again. */
  const [subscribed, setSubscribed] = useState(false);
  const [success, setSuccess] = useState<OrderCard[] | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  const method = period.method;
  const pickupAvailable = settings?.pickup.available ?? false;
  const npAvailable = settings?.novaPoshta.available ?? false;
  const bookingOpen = method === "PICKUP" ? pickupAvailable : npAvailable;
  const rentalVariantIds = rentals.map((i) => i.variantId).join(",");

  // Default to an available method once settings are known.
  useEffect(() => {
    if (!settings) return;
    if (method === "PICKUP" && !pickupAvailable && npAvailable) cart.setPeriod({ method: "NOVA_POSHTA" });
    if (method === "NOVA_POSHTA" && !npAvailable && pickupAvailable) cart.setPeriod({ method: "PICKUP" });
  }, [settings, method, pickupAvailable, npAvailable, cart]);

  const loadMonth = useCallback(
    (from: string, to: string) => {
      // A purchase alone does not depend on free days: every working day can be chosen.
      if (!rentalVariantIds) return setDays({});
      setDays(undefined);
      api
        .get<{ days: Array<{ date: string; free: boolean }> }>(`/api/storefront/calendar?variants=${rentalVariantIds}&from=${from}&to=${to}`)
        .then((r) => setDays((prev) => ({ ...(prev ?? {}), ...Object.fromEntries(r.days.map((d) => [d.date, d.free])) })))
        .catch(() => setDays({}));
    },
    [rentalVariantIds],
  );

  useEffect(() => {
    if (method !== "PICKUP") return;
    const get = (date: string | null) =>
      date ? api.get<{ slots: string[] }>(`/api/storefront/pickup-slots?date=${date}`).then((r) => r.slots).catch(() => []) : Promise.resolve(null);
    Promise.all([get(period.startDate), get(hasRent ? period.endDate : null)]).then(([start, end]) => setSlots({ start, end }));
  }, [method, period.startDate, period.endDate, hasRent]);

  // Rentals need the whole period. A purchase alone needs no dates (owner 02.12.2026, D-090): the day and time to
  // pick it up are agreed with the customer together with the pickup address.
  const periodComplete = hasRent
    ? !!period.startDate && !!period.endDate && (method === "NOVA_POSHTA" || (!!period.pickupTime && !!period.returnTime))
    : true;

  const rentalBody = useMemo(() => {
    if (!hasRent || !periodComplete) return null;
    return {
      items: rentals.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
      deliveryMethod: method,
      ...(method === "PICKUP"
        ? { pickupAt: `${period.startDate}T${period.pickupTime}`, returnAt: `${period.endDate}T${period.returnTime}` }
        : { startDate: period.startDate!, endDate: period.endDate! }),
    };
  }, [hasRent, rentals, method, period, periodComplete]);

  const rentalKey = rentalBody && bookingOpen ? JSON.stringify(rentalBody) : null;
  useEffect(() => {
    if (!rentalBody || !rentalKey) return;
    let alive = true;
    const timer = setTimeout(() => {
      api
        .post<{ available: boolean; estimate: Quote; lines: Array<{ variantId: string; requested: number; available: number }>; alternatives: Alternatives | null }>(
          "/api/storefront/availability",
          rentalBody,
        )
        .then((r) => {
          if (!alive) return;
          setRentalState({
            key: rentalKey,
            value: r.available
              ? { state: "ok", quote: r.estimate }
              : { state: "unavailable", lines: r.lines.filter((l) => l.available < l.requested), alternatives: r.alternatives, quote: r.estimate },
          });
        })
        .catch((e: ApiError) => alive && setRentalState({ key: rentalKey, value: { state: "error", code: errorKey(e) } }));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [rentalBody, rentalKey]);
  const rentalCheck: RentalCheck = !hasRent ? { state: "idle" } : !rentalKey ? { state: "idle" } : rentalState?.key === rentalKey ? rentalState.value : { state: "checking" };

  const purchaseBody = useMemo(() => (hasBuy ? { items: purchases.map((i) => ({ variantId: i.variantId, quantity: i.quantity })) } : null), [hasBuy, purchases]);
  const purchaseKey = purchaseBody ? JSON.stringify(purchaseBody) : null;
  useEffect(() => {
    if (!purchaseBody || !purchaseKey) return;
    let alive = true;
    const timer = setTimeout(() => {
      api
        .post<{ available: boolean; saleAmount: number; lines: PurchaseLine[] }>("/api/storefront/purchase", purchaseBody)
        .then((r) => {
          if (!alive) return;
          setPurchaseState({
            key: purchaseKey,
            value: r.available
              ? { state: "ok", saleAmount: r.saleAmount }
              : { state: "unavailable", lines: r.lines.filter((l) => l.salePrice === null || l.available < l.requested) },
          });
        })
        .catch((e: ApiError) => alive && setPurchaseState({ key: purchaseKey, value: { state: "error", code: errorKey(e) } }));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [purchaseBody, purchaseKey]);
  const purchaseCheck: PurchaseCheck = !purchaseKey ? { state: "idle" } : purchaseState?.key === purchaseKey ? purchaseState.value : { state: "checking" };

  const schema = useMemo(() => {
    const phone = z.string().refine((v) => normalizeUaPhone(v) !== null, "validation.phone");
    const optional = z.string().trim().optional();
    return z
      .object({
        contactFirstName: z.string().trim().min(1, "validation.name").max(60, "validation.name"),
        contactLastName: z.string().trim().min(1, "validation.lastName").max(60, "validation.lastName"),
        contactPhone: phone,
        marketingConsent: z.boolean().optional(),
        comment: z.string().max(1000).optional(),
        recipientName: optional,
        recipientPhone: optional,
        city: optional,
        warehouse: optional,
      })
      .superRefine((v, ctx) => {
        if (method !== "NOVA_POSHTA") return;
        if (!v.recipientName || v.recipientName.length < 2) ctx.addIssue({ code: "custom", path: ["recipientName"], message: "validation.required" });
        if (!v.recipientPhone || normalizeUaPhone(v.recipientPhone) === null) ctx.addIssue({ code: "custom", path: ["recipientPhone"], message: "validation.phone" });
        if (!v.city || v.city.length < 2) ctx.addIssue({ code: "custom", path: ["city"], message: "validation.required" });
        if (!v.warehouse) ctx.addIssue({ code: "custom", path: ["warehouse"], message: "validation.required" });
      });
  }, [method]);
  type FormValues = z.infer<typeof schema>;
  const form = useForm<FormValues>({ resolver: zodResolver(schema), mode: "onTouched" });
  const err = (name: keyof FormValues) => {
    const m = form.formState.errors[name]?.message;
    return m ? t(m as MessageKey) : undefined;
  };

  useEffect(() => {
    if (!inTelegram) return;
    api.get<{ customer: { firstName: string | null; lastName: string | null; phone: string | null; marketingConsent?: boolean } }>("/api/me").then(({ customer }) => {
      if (customer.firstName && !form.getValues("contactFirstName")) form.setValue("contactFirstName", customer.firstName);
      if (customer.lastName && !form.getValues("contactLastName")) form.setValue("contactLastName", customer.lastName);
      if (customer.phone && !form.getValues("contactPhone")) form.setValue("contactPhone", customer.phone);
      setSubscribed(Boolean(customer.marketingConsent));
    }).catch(() => undefined);
  }, [inTelegram, form]);

  const rentalQuote = rentalCheck.state === "ok" ? rentalCheck.quote : rentalCheck.state === "unavailable" ? rentalCheck.quote : undefined;
  const saleAmount = purchaseCheck.state === "ok" ? purchaseCheck.saleAmount : 0;
  const allOk = (!hasRent || rentalCheck.state === "ok") && (!hasBuy || purchaseCheck.state === "ok");
  const grandTotal = (hasRent && rentalCheck.state === "ok" ? rentalCheck.quote.totalDue : 0) + saleAmount;
  const prepaymentNow = hasRent && rentalCheck.state === "ok" ? (rentalCheck.quote.prepaymentAmount ?? 0) : 0;
  const canOrder = bookingOpen && inTelegram && periodComplete && allOk;
  const actionLabel = t(hasRent && hasBuy ? "cart.submitBoth" : hasBuy ? "cart.submitBuy" : "cart.submit");
  const mainLabel = `${actionLabel}${canOrder ? ` · ${formatMoney(grandTotal)}` : ""}`;

  const onSubmit = form.handleSubmit(async (values) => {
    if (!canOrder) return;
    setSubmitError(null);
    const body = {
      deliveryMethod: method,
      ...(hasRent
        ? method === "PICKUP"
          ? { pickupAt: `${period.startDate}T${period.pickupTime}`, returnAt: `${period.endDate}T${period.returnTime}` }
          : { startDate: period.startDate, endDate: period.endDate }
        : {}),
      rentalItems: rentals.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
      purchaseItems: purchases.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
    };
    const signature = JSON.stringify(body);
    try {
      const res = await api.post<{ orders: Array<{ bookingId: string; number: string; kind: "RENTAL" | "SALE" }> }>("/api/me/checkout", {
        ...body,
        idempotencyKey: checkoutKey(signature),
        // Contacts are asked only here, at the very end (owner's rule, D-058).
        contactName: `${values.contactFirstName.trim()} ${values.contactLastName.trim()}`,
        contactFirstName: values.contactFirstName.trim(),
        contactLastName: values.contactLastName.trim(),
        contactPhone: values.contactPhone,
        marketingConsent: values.marketingConsent === true,
        comment: values.comment || undefined,
        locale,
        ...(method === "NOVA_POSHTA"
          ? { novaPoshta: { recipientName: values.recipientName, recipientPhone: values.recipientPhone, city: values.city, warehouse: values.warehouse } }
          : {}),
      });
      const cards = await Promise.all(
        res.orders.map(async (o) => {
          const detail = await api.get<{ booking: OrderCard }>(`/api/me/bookings/${o.bookingId}`).catch(() => null);
          return detail?.booking ?? { id: o.bookingId, number: o.number, kind: o.kind, status: "RESERVED", paymentStatus: "UNPAID", totalDue: 0, holdExpiresAt: null };
        }),
      );
      setSheetOpen(false);
      setSuccess(cards);
      haptic("success");
      cart.clear();
    } catch (e) {
      haptic("error");
      const apiErr = e as ApiError;
      if (apiErr.code === "UNAVAILABLE" || apiErr.code === "NOT_FOR_SALE") {
        // Something in the cart changed: close the details and show what to fix in the cart.
        setSheetOpen(false);
        const d = (apiErr.details ?? {}) as { lines?: Array<{ variantId: string }>; alternatives?: Alternatives; purchaseLines?: PurchaseLine[]; variantIds?: string[] };
        if (d.lines && rentalKey) setRentalState({ key: rentalKey, value: { state: "unavailable", lines: d.lines, alternatives: d.alternatives ?? null } });
        if (purchaseKey && (d.purchaseLines || d.variantIds)) {
          const lines = d.purchaseLines ?? d.variantIds!.map((variantId) => ({ variantId, requested: 1, available: 0, salePrice: null }));
          setPurchaseState({ key: purchaseKey, value: { state: "unavailable", lines } });
        }
      }
      setSubmitError(t(errorKey(apiErr)));
    }
  });

  if (success) {
    const onlyRental = success.every((o) => o.kind === "RENTAL");
    return (
      <Screen title={t(onlyRental ? "success.title" : "success.titleOrder")}>
        <div className="space-y-3">
          {success.map((o) => (
            <Card key={o.id} className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold">{o.number}</span>
                <KindBadge kind={o.kind} />
              </div>
              <Row label={t("rental.status")} value={<BookingStatusBadge status={o.status} />} />
              <Row label={t("success.payment")} value={<PaymentBadge status={o.paymentStatus} />} />
              {o.totalDue > 0 && <Row label={t("common.total")} value={formatMoney(o.totalDue)} strong />}
              {o.holdExpiresAt && (
                <Notice tone="warn">
                  {t("success.hold")} {formatDateTime(o.holdExpiresAt)} — {t("success.holdText")}
                </Notice>
              )}
              <Link href={`/rentals/${o.id}`} className="block">
                <Button variant="secondary" block>{t(o.kind === "SALE" ? "success.toOrder" : "success.toRental")}</Button>
              </Link>
            </Card>
          ))}
        </div>
        <Link href="/rentals" className="mt-4 block"><Button block>{t("success.toOrders")}</Button></Link>
      </Screen>
    );
  }

  if (cart.ready && items.length === 0) {
    return (
      <Screen title={t("cart.title")} back>
        <EmptyState title={t("cart.empty")} text={t("cart.emptyText")} action={<Link href="/"><Button>{t("cart.toCatalog")}</Button></Link>} />
      </Screen>
    );
  }

  const rentalProblem = new Set(rentalCheck.state === "unavailable" ? rentalCheck.lines.map((l) => l.variantId) : []);
  const purchaseProblem = new Map(purchaseCheck.state === "unavailable" ? purchaseCheck.lines.map((l) => [l.variantId, l]) : []);

  return (
    <Screen title={t("cart.title")} back>
      <div className="space-y-5">
        <Section>
          <div className="space-y-2">
            {items.map((i: CartItem) => {
              const buying = i.mode === "BUY";
              const problem = buying ? purchaseProblem.get(i.variantId) : undefined;
              const flagged = buying ? Boolean(problem) : rentalProblem.has(i.variantId);
              return (
                <Card key={lineKey(i)} className={cx("space-y-1", flagged && "ring-2 ring-danger/50")}>
                  <div className="flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Link href={`/costume/${i.slug}`} className="block truncate font-semibold">{pick(i.name, locale)}</Link>
                        <KindBadge kind={buying ? "SALE" : "RENTAL"} />
                      </div>
                      {buying ? (
                        <p className="text-sm text-hint">
                          {i.sizeLabel} · {i.salePrice !== null ? formatMoney(i.salePrice) : "—"}
                          {i.quantity > 1 && i.salePrice !== null ? ` × ${i.quantity} = ${formatMoney(i.salePrice * i.quantity)}` : ""}
                        </p>
                      ) : (
                        <>
                          <p className="text-sm text-hint">{i.sizeLabel} · {formatMoney(i.dayPrice)} {t("common.perDay")}</p>
                          <p className="text-sm text-hint">
                            {t("common.deposit")}: {formatMoney(i.deposit)}
                            {i.quantity > 1 ? ` × ${i.quantity} = ${formatMoney(i.deposit * i.quantity)}` : ""}
                          </p>
                        </>
                      )}
                    </div>
                    <Stepper value={i.quantity} onChange={(v) => cart.setQuantity(i.variantId, i.mode, v)} />
                    <button type="button" onClick={() => cart.remove(i.variantId, i.mode)} className="p-1 text-hint" aria-label={t("cart.remove")}>
                      <IconX />
                    </button>
                  </div>
                  {problem && <p className="text-sm text-danger">{t(problem.salePrice === null ? "cart.rentOnly" : "cart.cannotBuy")}</p>}
                  {/* Change the choice right here (owner 02.12.2026, D-091): rent ↔ buy, same size and quantity. */}
                  {!buying && i.salePrice !== null && (
                    <button type="button" className="text-sm font-semibold text-accent" onClick={() => { haptic("light"); cart.switchMode(i.variantId, "RENT"); }}>
                      {t("cart.switchToBuy")} · {formatMoney(i.salePrice)}
                    </button>
                  )}
                  {buying && !i.isAccessory && i.dayPrice > 0 && (
                    <button type="button" className="text-sm font-semibold text-accent" onClick={() => { haptic("light"); cart.switchMode(i.variantId, "BUY"); }}>
                      {t("cart.switchToRent")} · {formatMoney(i.dayPrice)} {t("common.perDay")}
                    </button>
                  )}
                </Card>
              );
            })}
          </div>
        </Section>

        <Section title={t("cart.method")}>
          <div className="grid grid-cols-2 gap-2">
            {([
              ["PICKUP", t("cart.pickup"), IconStore, pickupAvailable],
              ["NOVA_POSHTA", t("cart.novaPoshta"), IconTruck, npAvailable],
            ] as const).map(([value, label, Icon, available]) => (
              <button
                key={value}
                type="button"
                disabled={!available}
                onClick={() => cart.setPeriod({ method: value, pickupTime: null, returnTime: null })}
                className={cx(
                  "flex flex-col items-start gap-1 rounded-3xl p-4 text-left transition disabled:opacity-50",
                  method === value ? "bg-accent text-white" : "bg-section",
                )}
              >
                <Icon className="h-6 w-6" />
                <span className="font-semibold">{label}</span>
                {!available && <span className="text-xs">{t("cart.notConfigured")}</span>}
              </button>
            ))}
          </div>
          {method === "PICKUP" && (settings?.pickup.address
            ? <p className="px-1 text-sm text-hint">{settings.pickup.address}</p>
            : settings?.pickup.available && <p className="px-1 text-sm text-hint">{t("cart.addressLater")}</p>)}
        </Section>

        {!settings ? null : !bookingOpen ? (
          <Notice tone="warn">{t("cart.bookingClosed")}</Notice>
        ) : hasRent ? (
          <Section title={t("cart.dates")}>
            <p className="px-1 text-sm text-hint">{method === "PICKUP" ? t("cart.datesHintPickup") : t("cart.datesHintNp")}</p>
            <RangeCalendar
              start={period.startDate}
              end={period.endDate}
              minDate={method === "NOVA_POSHTA" ? addDaysIso(kyivToday(), settings.novaPoshta.outboundTransitDays ?? 0) : kyivToday()}
              isDayAllowed={method === "PICKUP" ? (d) => settings.pickup.weekdays.includes(isoWeekday(d)) : undefined}
              availability={days}
              onChange={(start, end) => cart.setPeriod({ startDate: start, endDate: end, ...(start !== period.startDate ? { pickupTime: null } : {}), ...(end !== period.endDate ? { returnTime: null } : {}) })}
              onMonthChange={loadMonth}
            />
            {method === "PICKUP" && period.startDate && (
              <SlotPicker label={`${t("cart.pickupTime")} · ${formatDate(period.startDate)}`} slots={slots.start} value={period.pickupTime} onChange={(v) => cart.setPeriod({ pickupTime: v })} />
            )}
            {method === "PICKUP" && period.endDate && (
              <SlotPicker label={`${t("cart.returnTime")} · ${formatDate(period.endDate)}`} slots={slots.end} value={period.returnTime} onChange={(v) => cart.setPeriod({ returnTime: v })} />
            )}
            {hasBuy && <p className="px-1 text-sm text-hint">{t("cart.withRental")}</p>}
          </Section>
        ) : method === "PICKUP" ? (
          <Notice>{t("cart.purchasePickupLater")}</Notice>
        ) : (
          <Notice>{t("cart.npPurchase")}</Notice>
        )}

        {(rentalCheck.state === "checking" || purchaseCheck.state === "checking") && <Notice>{t("cart.checking")}</Notice>}
        {rentalCheck.state === "error" && <Notice tone="danger">{t(rentalCheck.code as MessageKey)}</Notice>}
        {purchaseCheck.state === "error" && <Notice tone="danger">{t(purchaseCheck.code as MessageKey)}</Notice>}
        {rentalCheck.state === "unavailable" && (
          <Card className="space-y-3">
            <p className="font-semibold text-danger">{t("cart.unavailable")}</p>
            {rentalCheck.alternatives && rentalCheck.alternatives.otherVariants.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.otherSizes")}</p>
                <div className="flex flex-wrap gap-2">
                  {rentalCheck.alternatives.otherVariants.map((v) => {
                    const from = rentals.find((i) => i.variantId === v.forVariantId);
                    if (!from) return null;
                    return (
                      <Chip key={v.variantId} onClick={() => cart.replaceVariant(v.forVariantId, { ...from, variantId: v.variantId, sizeLabel: v.sizeLabel, dayPrice: v.dayPrice, deposit: v.deposit })}>
                        {t("cart.replaceSize")} {v.sizeLabel}
                      </Chip>
                    );
                  })}
                </div>
              </div>
            )}
            {rentalCheck.alternatives && rentalCheck.alternatives.otherDates.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.otherDates")}</p>
                <div className="flex flex-wrap gap-2">
                  {rentalCheck.alternatives.otherDates.map((d) => (
                    <Chip key={d.startDate} onClick={() => cart.setPeriod({ startDate: d.startDate, endDate: d.endDate })}>
                      {formatDate(d.startDate)} – {formatDate(d.endDate)}
                    </Chip>
                  ))}
                </div>
              </div>
            )}
            {rentalCheck.alternatives && rentalCheck.alternatives.otherProducts.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.similar")}</p>
                {rentalCheck.alternatives.otherProducts.map((p) => (
                  <Link key={p.slug} href={`/costume/${p.slug}`} className="block font-medium text-link">{pick(p.name, locale)} · {p.sizeLabel}</Link>
                ))}
              </div>
            )}
          </Card>
        )}

        {allOk && periodComplete && bookingOpen && (
          <Card>
            <Notice tone="ok">{t(hasRent ? "cart.available" : "cart.availableBuy")}</Notice>
            <div className="mt-3">
              {hasRent && rentalQuote && (
                <>
                  <Row label={`${t("cart.rent")} · ${rentalQuote.billableDays} ${t("common.days")}`} value={formatMoney(rentalQuote.rentSubtotal)} />
                  {(rentalQuote.quantityDiscountAmount ?? 0) > 0 && (
                    <Row label={t("cart.quantityDiscount")} value={`−${formatMoney(rentalQuote.quantityDiscountAmount ?? 0)}`} />
                  )}
                  {rentalQuote.discountAmount - (rentalQuote.quantityDiscountAmount ?? 0) > 0 && (
                    <Row label={`${t("cart.discount")} ${rentalQuote.discountPercent}%`} value={`−${formatMoney(rentalQuote.discountAmount - (rentalQuote.quantityDiscountAmount ?? 0))}`} />
                  )}
                  {rentalQuote.feesAmount > 0 && <Row label={t("cart.fees")} value={formatMoney(rentalQuote.feesAmount)} />}
                  <Row label={t("common.deposit")} value={formatMoney(rentalQuote.depositAmount)} />
                </>
              )}
              {hasBuy && <Row label={t("cart.purchase")} value={formatMoney(saleAmount)} />}
              <Row label={t("cart.delivery")} value={method === "PICKUP" ? t("cart.deliveryPickup") : t("cart.deliveryTariff")} />
              <div className="my-2 border-t border-line" />
              <Row label={t("common.total")} value={formatMoney(grandTotal)} strong />
              {prepaymentNow > 0 && (
                <>
                  <Row label={t("cart.prepaymentNow")} value={formatMoney(prepaymentNow)} strong />
                  <Row label={t("cart.restOnReceipt")} value={formatMoney(grandTotal - prepaymentNow)} />
                </>
              )}
              {hasRent && (rentalQuote?.depositAmount ?? 0) > 0 && <p className="mt-2 text-sm">{t("cart.depositNote")}</p>}
              <p className="mt-1 text-xs text-hint">{t("cart.estimateNote")}</p>
            </div>
          </Card>
        )}
      </div>

      {bookingOpen && (
        <BottomBar>
          {!inTelegram && <Notice tone="warn">{t("cart.openInTelegram")}</Notice>}
          {submitError && !sheetOpen && <Notice tone="danger">{submitError}</Notice>}
          <Button
            type="button"
            block
            className="mt-2"
            disabled={!canOrder}
            onClick={() => {
              setSubmitError(null);
              setSheetOpen(true);
              haptic("light");
            }}
          >
            {mainLabel}
          </Button>
          <p className="mt-2 text-center text-xs text-hint">
            {t("cart.terms")} — <Link href="/terms" className="text-link">{t("nav.terms")}</Link>
          </p>
        </BottomBar>
      )}

      <Sheet
        open={sheetOpen}
        title={t("cart.details")}
        backLabel={t("cart.backToCart")}
        onClose={() => setSheetOpen(false)}
        footer={
          <>
            {submitError && <Notice tone="danger">{submitError}</Notice>}
            <Button form="checkout" type="submit" block className="mt-2" disabled={!canOrder} loading={form.formState.isSubmitting}>
              {form.formState.isSubmitting ? t("cart.submitting") : mainLabel}
            </Button>
            <p className="mt-2 text-center text-xs text-hint">
              {t("cart.terms")} — <Link href="/terms" className="text-link">{t("nav.terms")}</Link>
            </p>
          </>
        }
      >
        <form id="checkout" onSubmit={onSubmit} className="space-y-5" noValidate>
          <p className="px-1 text-sm text-hint">{t(method === "NOVA_POSHTA" ? "cart.detailsHint" : "cart.detailsHintPickup")}</p>
          <p className="px-1 text-sm text-hint">{t("cart.changeChoiceHint")}</p>
          <Section title={t("cart.contacts")}>
            <Card className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <Field label={t("cart.firstName")} error={err("contactFirstName")}>
                  <TextInput autoComplete="given-name" {...form.register("contactFirstName")} />
                </Field>
                <Field label={t("cart.lastName")} error={err("contactLastName")}>
                  <TextInput autoComplete="family-name" {...form.register("contactLastName")} />
                </Field>
              </div>
              <Field label={t("cart.phone")} error={err("contactPhone")}>
                <TextInput type="tel" inputMode="tel" autoComplete="tel" placeholder="+380" {...form.register("contactPhone")} />
              </Field>
            </Card>
          </Section>
          {method === "NOVA_POSHTA" && (
            <Section title={t("cart.recipient")}>
              <Card className="space-y-3">
                <Field label={t("cart.recipientName")} error={err("recipientName")}><TextInput autoComplete="name" {...form.register("recipientName")} /></Field>
                <Field label={t("cart.recipientPhone")} error={err("recipientPhone")}><TextInput type="tel" inputMode="tel" placeholder="+380" {...form.register("recipientPhone")} /></Field>
                <Field label={t("cart.city")} error={err("city")}><TextInput {...form.register("city")} /></Field>
                <Field label={t("cart.warehouse")} error={err("warehouse")}><TextInput {...form.register("warehouse")} /></Field>
                <p className="text-xs text-hint">{t("cart.npDirectoryNote")}</p>
              </Card>
            </Section>
          )}
          <Card className="space-y-3">
            <Field label={t("cart.comment")}>
              <TextArea {...form.register("comment")} />
            </Field>
            {!subscribed && (
              <label className="flex items-start gap-3 py-1 text-[15px]">
                <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--brand)]" {...form.register("marketingConsent")} />
                <span>
                  {t("cart.marketing")}
                  <span className="block text-xs text-hint">{t("cart.marketingNote")}</span>
                </span>
              </label>
            )}
          </Card>
        </form>
      </Sheet>
    </Screen>
  );
}

function KindBadge({ kind }: { kind: "RENTAL" | "SALE" }) {
  const { t } = useApp();
  return (
    <span className={cx("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold", kind === "SALE" ? "bg-ok/15 text-ok" : "bg-accent-soft text-accent")}>
      {t(kind === "SALE" ? "cart.modeBuy" : "cart.modeRent")}
    </span>
  );
}

function addDaysIso(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 1 = Monday … 7 = Sunday */
function isoWeekday(date: string): number {
  return ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

function SlotPicker({ label, slots, value, onChange }: { label: string; slots: string[] | null; value: string | null; onChange: (v: string) => void }) {
  const { t } = useApp();
  return (
    <div className="space-y-2">
      <p className="px-1 text-sm font-medium">{label}</p>
      {slots === null ? (
        <div className="h-10 animate-pulse rounded-2xl bg-line" />
      ) : slots.length === 0 ? (
        <Notice>{t("cart.noSlots")}</Notice>
      ) : (
        <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
          {slots.map((s) => (
            <Chip key={s} active={s === value} onClick={() => onChange(s)}>{s}</Chip>
          ))}
        </div>
      )}
    </div>
  );
}
