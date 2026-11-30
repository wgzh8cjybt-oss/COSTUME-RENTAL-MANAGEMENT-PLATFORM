"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useApp } from "@/client/app-context";
import { formatMoney, pick } from "@/client/format";
import { useFetch } from "@/client/use-fetch";
import { IconSearch } from "@/ui/icons";
import { Chip, EmptyState, ErrorState, Screen, Skeleton, TextInput, ThemeToggle } from "@/ui/kit";
import { Photo } from "@/ui/photo";

type Category = { id: string; slug: string; name: unknown };
type ProductCard = {
  id: string; slug: string; name: unknown; isInflatable: boolean; priceFrom: number; deposit: number; sizes: string[]; coverUrl: string | null;
};

export function CatalogScreen() {
  const { t, locale, settings } = useApp();
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [inflatable, setInflatable] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(timer);
  }, [q]);

  const categories = useFetch<{ categories: Category[] }>("/api/storefront/categories").data?.categories ?? [];
  const params = new URLSearchParams();
  if (debouncedQ) params.set("q", debouncedQ);
  if (category) params.set("category", category);
  if (inflatable) params.set("inflatable", "true");
  const query = useFetch<{ products: ProductCard[] }>(`/api/storefront/products?${params}`);
  const products = query.data?.products ?? null;
  const error = Boolean(query.error);
  const filtered = Boolean(debouncedQ || category || inflatable);
  const load = query.reload;

  return (
    <Screen>
      <div className="mb-4 rounded-[28px] bg-gradient-to-br from-[#7c3aed] to-[#a855f7] p-5 text-white shadow-[0_16px_40px_-20px_#7c3aed]">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm opacity-90">{settings?.brand ?? t("app.title")}</p>
            <h1 className="mt-1 text-[24px] font-bold leading-tight">{t("catalog.hello")}</h1>
          </div>
          <ThemeToggle onBrand />
        </div>
        <div className="relative mt-4">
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
