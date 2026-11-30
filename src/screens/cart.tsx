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
import { BottomBar, Button, Card, Chip, EmptyState, Field, Notice, Row, Screen, Section, Stepper, TextArea, TextInput, cx } from "@/ui/kit";
import { RangeCalendar } from "@/ui/range-calendar";
import { BookingStatusBadge, PaymentBadge } from "@/ui/status";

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
type Check =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; quote: Quote }
  | { state: "unavailable"; lines: Array<{ variantId: string }>; alternatives: Alternatives | null; quote?: Quote }
  | { state: "error"; code: string };

type BookingCard = { id: string; number: string; status: string; paymentStatus: string; totalDue: number; holdExpiresAt: string | null };

function errorKey(e: ApiError): MessageKey {
  const slot = Array.isArray(e.details) && e.details.some((d: { message?: string }) => d?.message === "PICKUP_SLOT_INVALID");
  if (slot) return "error.PICKUP_SLOT_INVALID";
  const key = `error.${e.code}`;
  return (["UNAVAILABLE", "TOO_SOON", "RENTAL_TOO_SHORT", "RENTAL_TOO_LONG", "SETTINGS_INCOMPLETE", "NOT_CONFIGURED", "UNAUTHENTICATED", "VALIDATION", "RATE_LIMITED", "NOT_FOUND"].includes(e.code)
    ? key
    : "common.errorText") as MessageKey;
}

function checkoutKey(signature: string): string {
  // Same order + period → same idempotency key, so a retried submit never books twice.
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

export function CartScreen() {
  const { t, locale, settings, inTelegram } = useApp();
  const cart = useCart();
  const { items, period } = cart;
  const [days, setDays] = useState<Record<string, boolean> | undefined>(undefined);
  const [slots, setSlots] = useState<{ start: string[] | null; end: string[] | null }>({ start: null, end: null });
  const [checkState, setCheckState] = useState<{ key: string; value: Check } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** Already subscribed to news: the optional checkbox is not shown again. */
  const [subscribed, setSubscribed] = useState(false);
  const [success, setSuccess] = useState<BookingCard | null>(null);

  const method = period.method;
  const pickupAvailable = settings?.pickup.available ?? false;
  const npAvailable = settings?.novaPoshta.available ?? false;
  const bookingOpen = method === "PICKUP" ? pickupAvailable : npAvailable;
  const variantIds = items.map((i) => i.variantId).join(",");

  // Default to an available method once settings are known.
  useEffect(() => {
    if (!settings) return;
    if (method === "PICKUP" && !pickupAvailable && npAvailable) cart.setPeriod({ method: "NOVA_POSHTA" });
    if (method === "NOVA_POSHTA" && !npAvailable && pickupAvailable) cart.setPeriod({ method: "PICKUP" });
  }, [settings, method, pickupAvailable, npAvailable, cart]);

  const loadMonth = useCallback(
    (from: string, to: string) => {
      if (!variantIds) return;
      setDays(undefined);
      api
        .get<{ days: Array<{ date: string; free: boolean }> }>(`/api/storefront/calendar?variants=${variantIds}&from=${from}&to=${to}`)
        .then((r) => setDays((prev) => ({ ...(prev ?? {}), ...Object.fromEntries(r.days.map((d) => [d.date, d.free])) })))
        .catch(() => setDays({}));
    },
    [variantIds],
  );

  useEffect(() => {
    if (method !== "PICKUP") return;
    const get = (date: string | null) =>
      date ? api.get<{ slots: string[] }>(`/api/storefront/pickup-slots?date=${date}`).then((r) => r.slots).catch(() => []) : Promise.resolve(null);
    Promise.all([get(period.startDate), get(period.endDate)]).then(([start, end]) => setSlots({ start, end }));
  }, [method, period.startDate, period.endDate]);

  const periodComplete =
    !!period.startDate && !!period.endDate && (method === "NOVA_POSHTA" || (!!period.pickupTime && !!period.returnTime));

  const requestBody = useMemo(() => {
    if (!periodComplete || items.length === 0) return null;
    return {
      items: items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
      deliveryMethod: method,
      ...(method === "PICKUP"
        ? { pickupAt: `${period.startDate}T${period.pickupTime}`, returnAt: `${period.endDate}T${period.returnTime}` }
        : { startDate: period.startDate!, endDate: period.endDate! }),
    };
  }, [items, method, period, periodComplete]);

  const checkKey = requestBody && bookingOpen ? JSON.stringify(requestBody) : null;
  useEffect(() => {
    if (!requestBody || !checkKey) return;
    let alive = true;
    const timer = setTimeout(() => {
      api
        .post<{ available: boolean; estimate: Quote; lines: Array<{ variantId: string; requested: number; available: number }>; alternatives: Alternatives | null }>(
          "/api/storefront/availability",
          requestBody,
        )
        .then((r) => {
          if (!alive) return;
          setCheckState({
            key: checkKey,
            value: r.available
              ? { state: "ok", quote: r.estimate }
              : { state: "unavailable", lines: r.lines.filter((l) => l.available < l.requested), alternatives: r.alternatives, quote: r.estimate },
          });
        })
        .catch((e: ApiError) => alive && setCheckState({ key: checkKey, value: { state: "error", code: errorKey(e) } }));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [requestBody, checkKey]);
  const check: Check = !checkKey ? { state: "idle" } : checkState?.key === checkKey ? checkState.value : { state: "checking" };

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

  const onSubmit = form.handleSubmit(async (values) => {
    if (!requestBody) return;
    setSubmitError(null);
    const signature = JSON.stringify(requestBody);
    try {
      const res = await api.post<{ bookingId: string; number: string }>("/api/me/bookings", {
        ...requestBody,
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
      const detail = await api.get<{ booking: BookingCard }>(`/api/me/bookings/${res.bookingId}`).catch(() => null);
      setSuccess(detail?.booking ?? { id: res.bookingId, number: res.number, status: "RESERVED", paymentStatus: "UNPAID", totalDue: 0, holdExpiresAt: null });
      haptic("success");
      cart.clear();
    } catch (e) {
      haptic("error");
      const apiErr = e as ApiError;
      if (apiErr.code === "UNAVAILABLE") {
        const d = apiErr.details as { lines: Array<{ variantId: string }>; alternatives: Alternatives };
        setCheckState({ key: signature, value: { state: "unavailable", lines: d.lines, alternatives: d.alternatives } });
      }
      setSubmitError(t(errorKey(apiErr)));
    }
  });

  if (success) {
    return (
      <Screen title={t("success.title")}>
        <Card className="space-y-3">
          <Row label={t("success.number")} value={<span className="font-bold">{success.number}</span>} />
          <Row label={t("rental.status")} value={<BookingStatusBadge status={success.status} />} />
          <Row label={t("success.payment")} value={<PaymentBadge status={success.paymentStatus} />} />
          {success.totalDue > 0 && <Row label={t("common.total")} value={formatMoney(success.totalDue)} strong />}
          {success.holdExpiresAt && (
            <Notice tone="warn">
              {t("success.hold")} {formatDateTime(success.holdExpiresAt)} — {t("success.holdText")}
            </Notice>
          )}
        </Card>
        <Link href={`/rentals/${success.id}`} className="mt-4 block"><Button block>{t("success.toRental")}</Button></Link>
      </Screen>
    );
  }

  if (cart.ready && items.length === 0) {
    return (
      <Screen title={t("cart.title")}>
        <EmptyState title={t("cart.empty")} text={t("cart.emptyText")} action={<Link href="/"><Button>{t("cart.toCatalog")}</Button></Link>} />
      </Screen>
    );
  }

  const unavailableIds = new Set(check.state === "unavailable" ? check.lines.map((l) => l.variantId) : []);
  const quote = check.state === "ok" ? check.quote : check.state === "unavailable" ? check.quote : undefined;
  const canSubmit = bookingOpen && inTelegram && check.state === "ok";

  return (
    <Screen title={t("cart.title")}>
      <div className="space-y-5">
        <Section>
          <div className="space-y-2">
            {items.map((i: CartItem) => (
              <Card key={i.variantId} className={cx("flex items-center gap-3", unavailableIds.has(i.variantId) && "ring-2 ring-danger/50")}>
                <div className="min-w-0 flex-1">
                  <Link href={`/costume/${i.slug}`} className="block truncate font-semibold">{pick(i.name, locale)}</Link>
                  <p className="text-sm text-hint">{i.sizeLabel} · {formatMoney(i.dayPrice)} {t("common.perDay")}</p>
                  <p className="text-sm text-hint">
                    {t("common.deposit")}: {formatMoney(i.deposit)}
                    {i.quantity > 1 ? ` × ${i.quantity} = ${formatMoney(i.deposit * i.quantity)}` : ""}
                  </p>
                </div>
                <Stepper value={i.quantity} onChange={(v) => cart.setQuantity(i.variantId, v)} />
                <button type="button" onClick={() => cart.remove(i.variantId)} className="p-1 text-hint" aria-label={t("cart.remove")}>
                  <IconX />
                </button>
              </Card>
            ))}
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
          {method === "PICKUP" && settings?.pickup.address && <p className="px-1 text-sm text-hint">{settings.pickup.address}</p>}
        </Section>

        {!settings ? null : !bookingOpen ? (
          <Notice tone="warn">{t("cart.bookingClosed")}</Notice>
        ) : (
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
          </Section>
        )}

        {check.state === "checking" && <Notice>{t("cart.checking")}</Notice>}
        {check.state === "error" && <Notice tone="danger">{t(check.code as MessageKey)}</Notice>}
        {check.state === "unavailable" && (
          <Card className="space-y-3">
            <p className="font-semibold text-danger">{t("cart.unavailable")}</p>
            {check.alternatives && check.alternatives.otherVariants.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.otherSizes")}</p>
                <div className="flex flex-wrap gap-2">
                  {check.alternatives.otherVariants.map((v) => {
                    const from = items.find((i) => i.variantId === v.forVariantId);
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
            {check.alternatives && check.alternatives.otherDates.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.otherDates")}</p>
                <div className="flex flex-wrap gap-2">
                  {check.alternatives.otherDates.map((d) => (
                    <Chip key={d.startDate} onClick={() => cart.setPeriod({ startDate: d.startDate, endDate: d.endDate })}>
                      {formatDate(d.startDate)} – {formatDate(d.endDate)}
                    </Chip>
                  ))}
                </div>
              </div>
            )}
            {check.alternatives && check.alternatives.otherProducts.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-hint">{t("cart.similar")}</p>
                {check.alternatives.otherProducts.map((p) => (
                  <Link key={p.slug} href={`/costume/${p.slug}`} className="block font-medium text-link">{pick(p.name, locale)} · {p.sizeLabel}</Link>
                ))}
              </div>
            )}
          </Card>
        )}

        {check.state === "ok" && quote && (
          <Card>
            <Notice tone="ok">{t("cart.available")}</Notice>
            <div className="mt-3">
              <Row label={`${t("cart.rent")} · ${quote.billableDays} ${t("common.days")}`} value={formatMoney(quote.rentSubtotal)} />
              {(quote.quantityDiscountAmount ?? 0) > 0 && (
                <Row label={t("cart.quantityDiscount")} value={`−${formatMoney(quote.quantityDiscountAmount ?? 0)}`} />
              )}
              {quote.discountAmount - (quote.quantityDiscountAmount ?? 0) > 0 && (
                <Row label={`${t("cart.discount")} ${quote.discountPercent}%`} value={`−${formatMoney(quote.discountAmount - (quote.quantityDiscountAmount ?? 0))}`} />
              )}
              {quote.feesAmount > 0 && <Row label={t("cart.fees")} value={formatMoney(quote.feesAmount)} />}
              <Row label={t("cart.delivery")} value={method === "PICKUP" ? t("cart.deliveryPickup") : t("cart.deliveryTariff")} />
              <Row label={t("common.deposit")} value={formatMoney(quote.depositAmount)} />
              <div className="my-2 border-t border-line" />
              <Row label={t("common.total")} value={formatMoney(quote.totalDue)} strong />
              {(quote.prepaymentAmount ?? 0) > 0 && (
                <>
                  <Row label={t("cart.prepaymentNow")} value={formatMoney(quote.prepaymentAmount ?? 0)} strong />
                  <Row label={t("cart.restOnReceipt")} value={formatMoney(quote.totalDue - (quote.prepaymentAmount ?? 0))} />
                </>
              )}
              <p className="mt-1 text-xs text-hint">{t("cart.estimateNote")}</p>
            </div>
          </Card>
        )}

        {bookingOpen && (
          <form id="checkout" onSubmit={onSubmit} className="space-y-5" noValidate>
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
            </Section>
            {method === "NOVA_POSHTA" && (
              <Section title={t("cart.recipient")}>
                <Card className="space-y-3">
                  <Field label={t("cart.recipientName")} error={err("recipientName")}><TextInput {...form.register("recipientName")} /></Field>
                  <Field label={t("cart.recipientPhone")} error={err("recipientPhone")}><TextInput type="tel" inputMode="tel" placeholder="+380" {...form.register("recipientPhone")} /></Field>
                  <Field label={t("cart.city")} error={err("city")}><TextInput {...form.register("city")} /></Field>
                  <Field label={t("cart.warehouse")} error={err("warehouse")}><TextInput {...form.register("warehouse")} /></Field>
                  <p className="text-xs text-hint">{t("cart.npDirectoryNote")}</p>
                </Card>
              </Section>
            )}
          </form>
        )}
      </div>

      {bookingOpen && (
        <BottomBar>
          {!inTelegram && <Notice tone="warn">{t("cart.openInTelegram")}</Notice>}
          {submitError && <Notice tone="danger">{submitError}</Notice>}
          <Button form="checkout" type="submit" block className="mt-2" disabled={!canSubmit} loading={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? t("cart.submitting") : `${t("cart.submit")}${quote && check.state === "ok" ? ` · ${formatMoney(quote.totalDue)}` : ""}`}
          </Button>
          <p className="mt-2 text-center text-xs text-hint">
            {t("cart.terms")} — <Link href="/terms" className="text-link">{t("nav.terms")}</Link>
          </p>
        </BottomBar>
      )}
    </Screen>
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
