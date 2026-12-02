"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { api } from "@/client/api";
import { useApp } from "@/client/app-context";
import { useCart, type CartMode } from "@/client/cart";
import { formatDate, formatMoney, kyivToday, pick } from "@/client/format";
import { haptic } from "@/client/telegram";
import { useFetch } from "@/client/use-fetch";
import { BottomBar, Button, Card, Chip, ErrorState, Notice, Screen, Section, Skeleton, Stepper, cx } from "@/ui/kit";
import { Gallery } from "@/ui/photo";
import { RangeCalendar } from "@/ui/range-calendar";

type Variant = { id: string; sizeLabel: string; heightMinCm: number | null; heightMaxCm: number | null; ageCategory: string | null; dayPrice: number; extraDayPrice: number | null; deposit: number };
type Product = {
  id: string; slug: string; kind: "COSTUME" | "ACCESSORY"; isInflatable: boolean; name: unknown; description: unknown; careInstructions: unknown;
  color: string | null; dayPrice: number; extraDayPrice: number | null; deposit: number; prepayment: number; minDays: number | null; maxDays: number | null;
  /** Price to buy one piece (D-066); null = rent only. */
  salePrice: number | null;
  category: { slug: string; name: unknown } | null;
  /** «Чим більше — тим вигідніше» (D-060). */
  quantityPrices: Array<{ quantity: number; dayPrice: number }>;
  photos: Array<{ id: string; url: string | null; isCover: boolean }>;
  variants: Variant[];
  kit: Array<{ name: unknown; isRequired: boolean; quantity: number }>;
  attributes: Array<{ code: string; name: unknown; valueType: string; options: unknown; value: unknown }>;
  accessories: Array<{ productId: string; slug: string; name: unknown; variants: Array<{ id: string; sizeLabel: string; dayPrice: number; deposit: number }> }>;
};

function attributeValue(a: Product["attributes"][number], locale: "uk" | "ru", yes: string, no: string) {
  if (a.valueType === "BOOLEAN") return a.value ? yes : no;
  if (a.valueType === "ENUM") {
    const opt = (a.options as Array<{ value: string; label: unknown }> | null)?.find((o) => o.value === a.value);
    return opt ? pick(opt.label, locale) : String(a.value);
  }
  return String(a.value);
}

export function CostumeScreen({ slug }: { slug: string }) {
  const { t, locale } = useApp();
  const cart = useCart();
  const query = useFetch<{ product: Product }>(`/api/storefront/products/${encodeURIComponent(slug)}`);
  const product = query.data?.product ?? null;
  const error = query.error ?? null;
  const load = query.reload;
  const [variantId, setVariantId] = useState<string | null>(null);
  const [qty, setQty] = useState(1);
  const [days, setDays] = useState<Record<string, boolean> | undefined>(undefined);
  const [added, setAdded] = useState(false);
  /** «Орендувати» or «Купити» (D-066). */
  const [mode, setMode] = useState<CartMode>("RENT");

  // The size shown before any tap is the first one: its free days load right away (before, the calendar waited
  // for a size tap and stayed greyed out — owner 01.12.2026: «не нажималась дата», D-083).
  const activeVariantId = variantId ?? product?.variants[0]?.id ?? null;
  const loadMonth = useCallback(
    (from: string, to: string) => {
      if (!activeVariantId) return;
      setDays(undefined);
      api
        .get<{ days: Array<{ date: string; free: boolean }> }>(`/api/storefront/calendar?variants=${activeVariantId}&from=${from}&to=${to}`)
        .then((r) => setDays(Object.fromEntries(r.days.map((d) => [d.date, d.free]))))
        .catch(() => setDays({}));
    },
    [activeVariantId],
  );

  if (error) {
    return (
      <Screen back>
        <ErrorState text={error.code === "NOT_FOUND" ? t("error.NOT_FOUND") : undefined} onRetry={error.code === "NOT_FOUND" ? undefined : load} />
      </Screen>
    );
  }
  if (!product) {
    return (
      <Screen back>
        <Skeleton className="aspect-[4/5] w-full" />
        <Skeleton className="mt-4 h-8 w-2/3" />
        <Skeleton className="mt-2 h-6 w-1/3" />
      </Screen>
    );
  }

  const name = pick(product.name, locale);
  const variant = product.variants.find((v) => v.id === variantId) ?? product.variants[0];
  const canBuy = product.salePrice !== null;
  // Every costume shows «Орендувати / Купити» (owner 01.12.2026, D-082); without a sale price buying waits for it.
  const showModes = product.kind !== "ACCESSORY" || canBuy;
  const buying = showModes && mode === "BUY";

  const addToCart = () => {
    if (!variant) return;
    cart.add({
      mode: buying ? "BUY" : "RENT",
      variantId: variant.id, productId: product.id, slug: product.slug, name: product.name, sizeLabel: variant.sizeLabel,
      dayPrice: variant.dayPrice, deposit: variant.deposit, salePrice: product.salePrice, isAccessory: product.kind === "ACCESSORY",
    }, qty);
    haptic("success");
    setAdded(true);
  };

  return (
    <Screen back>
      <Gallery photos={product.photos} alt={name} />
      <div className="mt-4 space-y-1 px-1">
        <h1 className="text-[24px] font-bold leading-tight">{name}</h1>
        {showModes && (
          <div className="my-2 grid grid-cols-2 gap-1 rounded-2xl bg-section p-1" role="tablist">
            {(["RENT", "BUY"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => {
                  setMode(m);
                  setAdded(false);
                  haptic("light");
                }}
                className={cx("min-h-10 rounded-xl text-[15px] font-semibold transition", mode === m ? "bg-accent text-white" : "text-hint")}
              >
                {t(m === "RENT" ? "costume.modeRent" : "costume.modeBuy")}
              </button>
            ))}
          </div>
        )}
        {buying && !canBuy ? (
          <>
            <p className="text-lg font-semibold text-hint">{t("costume.noSalePrice")}</p>
            <p className="text-sm text-hint">{t("costume.noSalePriceNote")}</p>
          </>
        ) : buying ? (
          <>
            <p className="text-lg">
              <span className="font-bold text-accent">{formatMoney(product.salePrice!)}</span>
              <span className="text-hint"> · {t("costume.buyPrice").toLowerCase()}</span>
            </p>
            <p className="text-sm text-hint">{t("costume.buyNote")}</p>
          </>
        ) : (
          <>
            <p className="text-lg">
              <span className="font-bold text-accent">{formatMoney(variant?.dayPrice ?? product.dayPrice)}</span>
              <span className="text-hint"> {t("common.perDay")}</span>
            </p>
            {variant?.extraDayPrice != null && variant.extraDayPrice !== variant.dayPrice && (
              <p className="text-sm text-hint">{formatMoney(variant.extraDayPrice)} — {t("costume.extraDay")}</p>
            )}
            <p className="text-sm text-hint">{t("common.deposit")}: {formatMoney(variant?.deposit ?? product.deposit)}</p>
            {(variant?.deposit ?? product.deposit) > 0 && <p className="text-xs text-hint">{t("costume.depositNote")}</p>}
            {product.prepayment > 0 && <p className="text-sm text-hint">{t("costume.prepayment")}: {formatMoney(product.prepayment)}</p>}
            {product.minDays && <p className="text-sm text-hint">{t("costume.minDays")}: {product.minDays}</p>}
          </>
        )}
      </div>

      {!buying && product.quantityPrices.length > 0 && (
        <div className="mt-4 rounded-3xl bg-accent-soft p-4">
          <p className="font-semibold text-accent">{t("costume.quantityTitle")}</p>
          <ul className="mt-2 space-y-1 text-[15px]">
            {[{ quantity: 1, dayPrice: variant?.dayPrice ?? product.dayPrice }, ...product.quantityPrices].map((r) => (
              <li key={r.quantity} className="flex items-start justify-between gap-3">
                <span>{r.quantity} {t("costume.quantityPcs")}</span>
                <span className="text-right">
                  <span className="block font-semibold tabular-nums">{formatMoney(r.dayPrice)} {t("common.perDay")}</span>
                  <span className="block text-xs text-hint tabular-nums">
                    {t("costume.plusDeposit")} {formatMoney(r.quantity * (variant?.deposit ?? product.deposit))}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-hint">
            {t("costume.quantityNote")}
          </p>
        </div>
      )}

      <div className="mt-5 space-y-5">
        {product.variants.length > 0 && (
          <Section title={t("costume.sizes")}>
            <div className="flex flex-wrap gap-2">
              {product.variants.map((v) => (
                <Chip key={v.id} active={v.id === variant?.id} onClick={() => setVariantId(v.id)}>
                  {v.sizeLabel}
                  {(v.heightMinCm || v.heightMaxCm) && (
                    <span className="ml-1 opacity-75">· {v.heightMinCm ?? "…"}–{v.heightMaxCm ?? "…"} {t("costume.cm")}</span>
                  )}
                </Chip>
              ))}
            </div>
          </Section>
        )}

        {product.kit.length > 0 && (
          <Section title={t("costume.kit")}>
            <Card>
              <ul className="divide-y divide-line">
                {product.kit.map((k, i) => (
                  <li key={i} className="flex items-center justify-between py-2 text-[15px]">
                    <span>{pick(k.name, locale)}{k.quantity > 1 ? ` × ${k.quantity}` : ""}</span>
                    <span className="text-xs text-hint">{k.isRequired ? t("costume.required") : t("costume.optional")}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </Section>
        )}

        {product.attributes.length > 0 && (
          <Section title={t("costume.details")}>
            <Card>
              {product.attributes.map((a) => (
                <div key={a.code} className="flex justify-between gap-3 py-1.5 text-[15px]">
                  <span className="text-hint">{pick(a.name, locale)}</span>
                  <span>{attributeValue(a, locale, "✓", "—")}</span>
                </div>
              ))}
            </Card>
          </Section>
        )}

        {pick(product.description, locale) && (
          <Section title={t("costume.description")}>
            <Card><p className="whitespace-pre-line text-[15px] leading-relaxed">{pick(product.description, locale)}</p></Card>
          </Section>
        )}

        {pick(product.careInstructions, locale) && (
          <Section title={t("costume.care")}>
            <Card><p className="whitespace-pre-line text-[15px] text-hint">{pick(product.careInstructions, locale)}</p></Card>
          </Section>
        )}

        {variant && !buying && (
          <Section title={t("costume.calendar")}>
            {/* The dates are picked right here and kept in the cart (owner 01.12.2026, D-083). */}
            <RangeCalendar
              key={variant.id}
              start={cart.period.startDate}
              end={cart.period.endDate}
              minDate={kyivToday()}
              availability={days}
              onChange={(start, end) => {
                haptic("light");
                cart.setPeriod({
                  startDate: start, endDate: end,
                  ...(start !== cart.period.startDate ? { pickupTime: null } : {}),
                  ...(end !== cart.period.endDate ? { returnTime: null } : {}),
                });
              }}
              onMonthChange={loadMonth}
            />
            <p className="px-1 text-xs text-hint">
              {days && Object.keys(days).length > 0 && !Object.values(days).some(Boolean)
                ? t("costume.noFreeDates")
                : cart.period.startDate && cart.period.endDate
                  ? `${t("costume.datesChosen")}: ${formatDate(cart.period.startDate)} – ${formatDate(cart.period.endDate)}`
                  : cart.period.startDate
                    ? t("costume.pickEnd")
                    : t("costume.pickDates")}
            </p>
          </Section>
        )}

        {product.accessories.length > 0 && (
          <Section title={t("costume.accessories")}>
            <div className="space-y-2">
              {product.accessories.map((a) => {
                const v = a.variants[0];
                if (!v) return null;
                return (
                  <Card key={a.productId} className="flex items-center justify-between gap-3">
                    <div>
                      <p className="font-medium">{pick(a.name, locale)}</p>
                      <p className="text-sm text-hint">{formatMoney(v.dayPrice)} {t("common.perDay")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        cart.add({
                          mode: "RENT", variantId: v.id, productId: a.productId, slug: a.slug, name: a.name, sizeLabel: v.sizeLabel,
                          dayPrice: v.dayPrice, deposit: v.deposit, salePrice: null, isAccessory: true,
                        });
                        haptic("light");
                      }}
                    >
                      {t("costume.add")}
                    </Button>
                  </Card>
                );
              })}
            </div>
          </Section>
        )}
      </div>

      <BottomBar>
        {added ? (
          <div className="flex items-center gap-3">
            <Notice tone="ok">{t("costume.added")}</Notice>
            <Link href="/cart" className="ml-auto"><Button>{t("nav.cart")}</Button></Link>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <Stepper value={qty} onChange={setQty} min={1} />
            <Button block onClick={addToCart} disabled={!variant || (buying && !canBuy)}>{t(buying ? "costume.addToCartBuy" : "costume.addToCart")}</Button>
          </div>
        )}
      </BottomBar>
    </Screen>
  );
}
