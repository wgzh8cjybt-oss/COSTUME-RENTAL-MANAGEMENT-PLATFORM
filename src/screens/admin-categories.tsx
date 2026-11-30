"use client";

import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { formatMoney, pick } from "@/client/format";
import { haptic } from "@/client/telegram";
import { useFetch } from "@/client/use-fetch";
import { Button, Card, EmptyState, ErrorState, Field, Notice, Section, Skeleton, TextInput } from "@/ui/kit";
import { AdminShell, useMe } from "./admin";
import { AccessDenied } from "./admin-panel";

/**
 * Categories and «Чим більше — тим вигідніше» (D-060, owner's choice «2а»): a table per category
 * «N costumes → price per day for all of them»; all costumes of the category in one booking count
 * together. One costume always costs its card price, so rows start at 2. Above the table: the nearest
 * row + the regular price for each further costume.
 */
type Category = {
  id: string; slug: string; name: { uk?: string }; isPublished: boolean; products: number; dayPrices: number[];
  quantityPrices: Array<{ quantity: number; dayPrice: number }>;
};

export function AdminCategoriesScreen() {
  return (
    <AdminShell title="Категорії" back>
      <CategoriesBody />
    </AdminShell>
  );
}

function CategoriesBody() {
  const me = useMe();
  const res = useFetch<{ categories: Category[] }>(me?.can.catalog ? "/api/admin/categories" : null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!me) return null;
  if (!me.can.catalog) return <AccessDenied text="Категорії та ціни налаштовує власник." />;
  if (res.error) return <ErrorState onRetry={res.reload} />;
  if (!res.data) return <Skeleton className="h-40" />;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/admin/categories", { name: { uk: name.trim() }, isPublished: true });
      haptic("success");
      setName("");
      res.reload();
    } catch {
      haptic("error");
      setError("Не вдалося створити категорію. Спробуйте іншу назву.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <Notice>
        Категорія обирається в картці костюма. Таблиця «Чим більше — тим вигідніше» рахує разом усі костюми категорії
        в одному бронюванні — наприклад, мишка + кіт + 2 динозаври = 4 костюми.
      </Notice>
      {res.data.categories.length === 0 && <EmptyState title="Категорій ще немає" text="Створіть першу, наприклад «Надувні костюми»." />}
      {res.data.categories.map((c) => <CategoryEditor key={c.id} category={c} onSaved={res.reload} />)}
      <Section title="Нова категорія">
        <Card className="space-y-3">
          <Field label="Назва"><TextInput aria-label="Назва нової категорії" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          {error && <Notice tone="danger">{error}</Notice>}
          <Button block loading={busy} disabled={name.trim().length < 2} onClick={create}>Створити категорію</Button>
        </Card>
      </Section>
    </div>
  );
}

type Row = { quantity: string; price: string };
const toRows = (tiers: Category["quantityPrices"]): Row[] =>
  [...tiers].sort((a, b) => a.quantity - b.quantity).map((r) => ({ quantity: String(r.quantity), price: String(r.dayPrice / 100) }));
/** "1 400,50" → 140050 kopecks; empty → NaN (a row without a price is an error, not 0 ₴). */
const kop = (v: string) => {
  const t = v.replace(",", ".").replace(/\s/g, "");
  return t === "" ? NaN : Math.round(Number(t) * 100);
};

function CategoryEditor({ category: c, onSaved }: { category: Category; onSaved: () => void }) {
  const [name, setName] = useState(c.name.uk ?? "");
  const [published, setPublished] = useState(c.isPublished);
  const [rows, setRows] = useState<Row[]>(toRows(c.quantityPrices));
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const parsed = rows
    .filter((r) => r.quantity.trim() !== "" || r.price.trim() !== "")
    .map((r) => ({ quantity: Number(r.quantity), dayPrice: kop(r.price) }));
  const invalid = parsed.some((r) => !Number.isInteger(r.quantity) || r.quantity < 2 || r.quantity > 100 || !Number.isFinite(r.dayPrice) || r.dayPrice < 1);
  const duplicate = new Set(parsed.map((r) => r.quantity)).size !== parsed.length;

  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const addRow = () => {
    const next = Math.max(1, ...parsed.map((r) => r.quantity).filter(Number.isFinite)) + 1;
    setRows((rs) => [...rs, { quantity: String(next), price: "" }]);
  };

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.patch(`/api/admin/categories/${c.id}`, { name: { uk: name.trim() }, isPublished: published, quantityPrices: parsed });
      haptic("success");
      setRows(toRows(parsed));
      setMsg({ tone: "ok", text: "✅ Збережено. Нові ціни діють для нових бронювань." });
      onSaved();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: (e as ApiError).code === "FORBIDDEN" ? "⛔ Недостатньо прав." : "Перевірте рядки таблиці." });
    } finally {
      setBusy(false);
    }
  };

  const sorted = [...parsed].filter((r) => Number.isFinite(r.dayPrice)).sort((a, b) => a.quantity - b.quantity);
  return (
    <Section title={pick(c.name, "uk") || c.slug}>
      <Card className="space-y-3">
        <Field label="Назва"><TextInput value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <label className="flex items-center justify-between py-1 text-[15px]">
          Показувати в каталозі
          <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={published} onChange={(e) => setPublished(e.target.checked)} />
        </label>
        <p className="text-xs text-hint">Костюмів у категорії: {c.products}</p>

        <p className="pt-2 font-semibold">Чим більше — тим вигідніше</p>
        <p className="text-xs text-hint">
          Ціна за добу разом за 2, 3, 4… костюми цієї категорії в одному бронюванні. Один костюм — завжди за ціною
          з його картки. Якщо костюмів більше, ніж у таблиці, — діє найближчий рядок, а кожен наступний костюм за
          звичайною ціною. Дорожче за звичайну ціну не буде. Порожня таблиця — без знижки.
        </p>
        {c.dayPrices.length > 1 && (
          <Notice tone="warn">
            У категорії костюми з різною ціною за добу: {c.dayPrices.map((p) => formatMoney(p)).join(", ")}. Таблиця рахує їх
            разом — наприклад, рядок «2 шт.» діє для будь-яких двох костюмів цієї категорії.
          </Notice>
        )}
        {rows.length > 0 && (
          <div className="grid grid-cols-[1fr_1.4fr_2.25rem] gap-2 px-1 text-sm font-medium text-hint">
            <span>Кількість, шт.</span>
            <span>Ціна за добу, грн</span>
          </div>
        )}
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_1.4fr_2.25rem] items-center gap-2">
            <TextInput aria-label="Кількість, шт." inputMode="numeric" value={r.quantity} onChange={(e) => setRow(i, { quantity: e.target.value })} />
            <TextInput aria-label="Ціна за добу, грн" inputMode="decimal" value={r.price} onChange={(e) => setRow(i, { price: e.target.value })} />
            <button type="button" aria-label="Видалити рядок" className="h-11 text-danger" onClick={() => setRows((rs) => rs.filter((_, k) => k !== i))}>✕</button>
          </div>
        ))}
        <Button variant="secondary" block onClick={addRow}>+ Додати рядок</Button>
        {sorted.length > 0 && !invalid && !duplicate && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-hint">
            {sorted.map((r) => <span key={r.quantity} className="whitespace-nowrap">{r.quantity} шт. — {formatMoney(r.dayPrice)}</span>)}
          </div>
        )}
        {(invalid || duplicate) && (
          <Notice tone="danger">{duplicate ? "Однакова кількість у двох рядках." : "Кількість — ціле число від 2 до 100, ціна — сума більше 0 грн."}</Notice>
        )}
        {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
        <Button block loading={busy} disabled={invalid || duplicate || name.trim().length < 2} onClick={save}>Зберегти</Button>
      </Card>
    </Section>
  );
}
