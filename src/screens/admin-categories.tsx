"use client";

import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { pick } from "@/client/format";
import { haptic } from "@/client/telegram";
import { useFetch } from "@/client/use-fetch";
import { Button, Card, EmptyState, ErrorState, Field, Notice, Section, Skeleton, TextInput } from "@/ui/kit";
import { AdminShell, useMe } from "./admin";
import { AccessDenied } from "./admin-panel";

/**
 * Catalog categories: create by name, rename, show or hide in the catalog. The category of a costume is
 * chosen in its card; «Чим більше — тим вигідніше» prices live in each costume's card (D-060).
 */
type Category = { id: string; slug: string; name: { uk?: string }; isPublished: boolean; products: number };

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
  if (!me.can.catalog) return <AccessDenied text="Категорії налаштовує власник." />;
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
        Категорії допомагають клієнтам шукати в каталозі. Категорія костюма обирається в його картці. Ціни, завдаток
        і «Чим більше — тим вигідніше» — у картці кожного костюма.
      </Notice>
      {res.data.categories.length === 0 && <EmptyState title="Категорій ще немає" text="Створіть першу нижче." />}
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

function CategoryEditor({ category: c, onSaved }: { category: Category; onSaved: () => void }) {
  const [name, setName] = useState(c.name.uk ?? "");
  const [published, setPublished] = useState(c.isPublished);
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.patch(`/api/admin/categories/${c.id}`, { name: { uk: name.trim() }, isPublished: published });
      haptic("success");
      setMsg({ tone: "ok", text: "✅ Збережено." });
      onSaved();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: (e as ApiError).code === "FORBIDDEN" ? "⛔ Недостатньо прав." : "Не вдалося зберегти." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={pick(c.name, "uk") || c.slug}>
      <Card className="space-y-3">
        <Field label="Назва"><TextInput value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <label className="flex items-center justify-between py-1 text-[15px]">
          Показувати в каталозі
          <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={published} onChange={(e) => setPublished(e.target.checked)} />
        </label>
        <p className="text-xs text-hint">Костюмів у категорії: {c.products}</p>
        {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
        <Button block loading={busy} disabled={name.trim().length < 2} onClick={save}>Зберегти</Button>
      </Card>
    </Section>
  );
}
