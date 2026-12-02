"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useApp } from "@/client/app-context";
import { formatMoney, pick } from "@/client/format";
import { useFetch } from "@/client/use-fetch";
import { IconSearch } from "@/ui/icons";
import { NightScene } from "@/ui/brand";
import { Chip, EmptyState, ErrorState, Screen, Skeleton, TextInput } from "@/ui/kit";
import { Photo } from "@/ui/photo";

type Category = { id: string; slug: string; name: unknown };
type ProductCard = {
  id: string; slug: string; name: unknown; isInflatable: boolean; priceFrom: number; deposit: number; sizes: string[]; coverUrl: string | null;
};
/** «Підбірки» above the catalog (D-073). */
type Collection = { key: string; kind: "OWN" | "RECOMMENDED" | "NEW" | "POPULAR"; name: unknown; emoji: string | null; products: ProductCard[] };
const COLLECTION_TITLE = { RECOMMENDED: "collections.recommended", NEW: "collections.new", POPULAR: "collections.popular" } as const;

export function CatalogScreen() {
  const { t, locale } = useApp();
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [inflatable, setInflatable] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(timer);
  }, [q]);

  const categories = useFetch<{ categories: Category[] }>("/api/storefront/categories").data?.categories ?? [];
  const collections = useFetch<{ collections: Collection[] }>("/api/storefront/collections").data?.collections ?? [];
  const params = new URLSearchParams();
  if (debouncedQ) params.set("q", debouncedQ);
  if (category) params.set("category", category);
  if (inflatable) params.set("inflatable", "true");
  const query = useFetch<{ products: ProductCard[] }>(`/api/storefront/products?${params}`);
  const products = query.data?.products ?? null;
  const error = Boolean(query.error);
  const filtered = Boolean(debouncedQ || category || inflatable);
  const load = query.reload;

  // «Назад» in the catalog (owner 02.12.2026, D-091): out of a search or a filter back to the whole catalog.
  const showAll = () => {
    setQ("");
    setDebouncedQ("");
    setCategory(null);
    setInflatable(false);
  };

  return (
    <Screen back={filtered} onBack={showAll} backLabel={t("catalog.backToAll")}>
      {/* Night sky of the owner's banners: stars, moon, the glowing mask and a castle (D-067). */}
      <div className="relative mb-4 overflow-hidden rounded-[28px] bg-[radial-gradient(120%_90%_at_85%_10%,#4c1d95_0%,#2a1065_45%,#140a35_100%)] p-5 text-white shadow-[0_18px_44px_-22px_#4c1d95]">
        <NightScene />
        <div className="relative">
          <p className="font-display text-[11px] font-semibold uppercase tracking-[0.2em] text-[#d8ccff]">{t("app.title")}</p>
          <h1 className="mt-1.5 max-w-[62%] font-display text-[26px] font-bold leading-[1.15] [text-wrap:balance]">{t("catalog.hello")}</h1>
        </div>
        <div className="relative mt-14">
          <IconSearch className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#6f6a80]" />
          <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("catalog.search")} className="border-0 bg-white pl-11 text-[#16141d]" />
        </div>
      </div>

      <div className="no-scrollbar -mx-4 mb-4 flex gap-2 overflow-x-auto px-4">
        <Chip active={!category && !inflatable} onClick={() => { setCategory(null); setInflatable(false); }}>{t("catalog.all")}</Chip>
        <Chip active={inflatable} onClick={() => setInflatable((v) => !v)}>{t("catalog.inflatable")}</Chip>
        {categories.map((c) => (
          <Chip key={c.id} active={category === c.slug} onClick={() => setCategory(category === c.slug ? null : c.slug)}>
            {pick(c.name, locale)}
          </Chip>
        ))}
      </div>

      {error && <ErrorState onRetry={load} />}
      {!error && products === null && (
        <div className="grid grid-cols-2 gap-3">
          {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="aspect-[3/4]" />)}
        </div>
      )}
      {!error && products?.length === 0 && (
        !filtered
          ? <EmptyState title={t("catalog.empty")} text={t("catalog.emptyText")} />
          : <EmptyState title={t("catalog.notFound")} text={t("catalog.notFoundText")} />
      )}
      {/* Collections only on the plain catalog: a search or a filter shows just the results. */}
      {!error && !filtered && products && products.length > 0 && collections.length > 0 && (
        <div className="mb-5 space-y-5">
          {collections.map((c) => (
            <section key={c.key} aria-label={c.kind === "OWN" ? pick(c.name, locale) : t(COLLECTION_TITLE[c.kind])}>
              <h2 className="mb-2 px-1 font-display text-[17px] font-bold">
                {c.emoji ? `${c.emoji} ` : ""}{c.kind === "OWN" ? pick(c.name, locale) : t(COLLECTION_TITLE[c.kind])}
              </h2>
              <ul className="no-scrollbar -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1">
                {c.products.map((p) => (
                  <li key={p.id} className="w-[42%] shrink-0 snap-start">
                    <Link href={`/costume/${p.slug}`} className="block overflow-hidden rounded-3xl bg-section active:scale-[0.99]">
                      <Photo url={p.coverUrl} alt={pick(p.name, locale)} className="aspect-[4/5] w-full" />
                      <div className="space-y-0.5 p-2.5">
                        <p className="line-clamp-2 text-[14px] font-semibold leading-snug">{pick(p.name, locale)}</p>
                        <p className="text-[13px]">
                          <span className="text-hint">{t("common.from")} </span>
                          <span className="font-bold text-accent">{formatMoney(p.priceFrom)}</span>
                        </p>
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <h2 className="px-1 font-display text-[17px] font-bold">{t("collections.allItems")}</h2>
        </div>
      )}
      {!error && products && products.length > 0 && (
        <ul className="grid grid-cols-2 gap-3">
          {products.map((p) => (
            <li key={p.id}>
              <Link href={`/costume/${p.slug}`} className="block overflow-hidden rounded-3xl bg-section active:scale-[0.99]">
                <Photo url={p.coverUrl} alt={pick(p.name, locale)} className="aspect-[4/5] w-full" />
                <div className="space-y-1 p-3">
                  <p className="line-clamp-2 text-[15px] font-semibold leading-snug">{pick(p.name, locale)}</p>
                  <p className="text-sm">
                    <span className="text-hint">{t("common.from")} </span>
                    <span className="font-bold text-accent">{formatMoney(p.priceFrom)}</span>
                    <span className="text-hint"> {t("common.perDay")}</span>
                  </p>
                  {p.sizes.length > 0 && <p className="truncate text-xs text-hint">{p.sizes.join(" · ")}</p>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Screen>
  );
}
