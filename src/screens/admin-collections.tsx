"use client";

import { useState } from "react";
import { api } from "@/client/api";
import { pick } from "@/client/format";
import { haptic } from "@/client/telegram";
import { useFetch } from "@/client/use-fetch";
import { Badge, Button, Card, Chip, EmptyState, ErrorState, Field, InfoTip, Notice, Section, Sheet, Skeleton, TextInput, cx } from "@/ui/kit";
import { Photo } from "@/ui/photo";
import { AdminShell, useMe } from "./admin";
import { AccessDenied } from "./admin-panel";

/**
 * «Підбірки» (D-073, owner 01.12.2026): carousels above the client catalog. The owner makes their own
 * (e.g. «🎄 Новий рік») and ticks the costumes; «Рекомендуємо», «Новинки» and «Популярне» fill
 * themselves. Hidden collections stay here (nothing is deleted).
 */
type Collection = { id: string; slug: string; name: { uk?: string }; emoji: string | null; isActive: boolean; productIds: string[] };
type ProductItem = { id: string; sku: string; name: unknown; status: string; isRecommended: boolean; coverUrl: string | null };
type Data = { collections: Collection[]; products: ProductItem[] };

/** One-tap starting points; the owner can name a collection anything. */
const QUICK: Array<[string, string]> = [
  ["🎄", "Новий рік"], ["🎂", "День народження"], ["🎃", "Хелловін"], ["💝", "День закоханих"], ["🎓", "Випускний"], ["📸", "Фотосесія"],
];

export function AdminCollectionsScreen() {
  return (
    <AdminShell title="Підбірки" back>
      <CollectionsBody />
    </AdminShell>
  );
}

function CollectionsBody() {
  const me = useMe();
  const res = useFetch<Data>(me?.can.catalog ? "/api/admin/collections" : null);
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  if (!me) return null;
  if (!me.can.catalog) return <AccessDenied text="Підбірки налаштовує власник." />;
  if (res.error) return <ErrorState onRetry={res.reload} />;
  if (!res.data) return <Skeleton className="h-40" />;
  const { collections, products } = res.data;
  const published = products.filter((p) => p.status === "PUBLISHED");

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      haptic("success");
      setMsg({ tone: "ok", text: ok });
      res.reload();
      return true;
    } catch {
      haptic("error");
      setMsg({ tone: "danger", text: "Не вдалося зберегти. Спробуйте ще раз." });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const create = async (n: string, e: string) => {
    if (await run(() => api.post("/api/admin/collections", { name: n.trim(), emoji: e.trim() || null }), `Підбірку «${n.trim()}» створено — додайте костюми.`)) {
      setName("");
      setEmoji("");
    }
  };
  const move = (index: number, dir: -1 | 1) => {
    const ids = collections.map((c) => c.id);
    const j = index + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    void run(() => api.post("/api/admin/collections", { action: "order", ids }), "Порядок збережено.");
  };
  const open = collections.find((c) => c.id === editing) ?? null;

  return (
    <div className="space-y-5">
      <Notice>
        Підбірки — це стрічки над каталогом у клієнтів. Ваші підбірки йдуть першими, у вашому порядку; клієнти бачать лише
        опубліковані костюми.
      </Notice>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}

      <Section title="Ваші підбірки">
        {collections.length === 0 && <EmptyState title="Ще немає" text="Створіть першу нижче — наприклад, «🎄 Новий рік»." />}
        <ul className="space-y-3">
          {collections.map((c, i) => {
            const inside = c.productIds.filter((id) => published.some((p) => p.id === id)).length;
            return (
              <li key={c.id}>
                <Card className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold">{c.emoji ? `${c.emoji} ` : ""}{c.name.uk}</p>
                      <p className="text-sm text-hint">
                        Костюмів: {c.productIds.length}
                        {c.productIds.length > inside ? ` · клієнти бачать ${inside} (решта — чернетки)` : ""}
                      </p>
                    </div>
                    {!c.isActive && <Badge tone="neutral">прихована</Badge>}
                  </div>
                  <div className="grid grid-cols-[1fr_auto_auto] gap-2">
                    <Button variant="secondary" onClick={() => setEditing(c.id)}>Костюми й назва</Button>
                    <Button variant="ghost" aria-label="Вище" disabled={busy || i === 0} onClick={() => move(i, -1)}>↑</Button>
                    <Button variant="ghost" aria-label="Нижче" disabled={busy || i === collections.length - 1} onClick={() => move(i, 1)}>↓</Button>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      </Section>

      <Section title="Нова підбірка">
        <Card className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {QUICK.filter(([, n]) => !collections.some((c) => c.name.uk === n)).map(([e, n]) => (
              <Chip key={n} onClick={() => { setName(n); setEmoji(e); }} active={name === n}>{e} {n}</Chip>
            ))}
          </div>
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <Field label="Значок"><TextInput aria-label="Значок підбірки" value={emoji} onChange={(e) => setEmoji(e.target.value)} placeholder="🎄" /></Field>
            <Field label="Назва"><TextInput aria-label="Назва підбірки" value={name} onChange={(e) => setName(e.target.value)} placeholder="Новий рік" /></Field>
          </div>
          <Button block loading={busy} disabled={name.trim().length < 2} onClick={() => create(name, emoji)}>Створити підбірку</Button>
        </Card>
      </Section>

      <Section title="Наповнюються самі" action={
        <InfoTip title="Автоматичні підбірки">
          <p><b>⭐ Рекомендуємо</b> — костюми, де у картці відмічено «Показувати в рекомендаціях».</p>
          <p><b>✨ Новинки</b> — опубліковані за останні 30 днів, найновіші першими. Поки нове все — стрічку не показуємо: усе й так видно в каталозі.</p>
          <p><b>🔥 Популярне</b> — найчастіше бронюють за останні 90 днів. З’явиться, коли таких костюмів буде хоча б два.</p>
        </InfoTip>
      }>
        <Card className="space-y-1 text-[15px]">
          <p>⭐ Рекомендуємо — {products.filter((p) => p.isRecommended && p.status === "PUBLISHED").length} у каталозі</p>
          <p>✨ Новинки — за 30 днів, самі</p>
          <p>🔥 Популярне — за бронюваннями, само</p>
        </Card>
      </Section>

      {open && (
        <CollectionEditor key={open.id} collection={open} products={products} busy={busy} onClose={() => setEditing(null)} run={run} />
      )}
    </div>
  );
}

function CollectionEditor({ collection: c, products, busy, onClose, run }: {
  collection: Collection; products: ProductItem[]; busy: boolean; onClose: () => void;
  run: (fn: () => Promise<unknown>, ok: string) => Promise<boolean>;
}) {
  const [name, setName] = useState(c.name.uk ?? "");
  const [emoji, setEmoji] = useState(c.emoji ?? "");
  const [chosen, setChosen] = useState<string[]>(c.productIds);
  const toggle = (id: string) => setChosen((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  const save = async () => {
    const ok = await run(
      () => api.patch(`/api/admin/collections/${c.id}`, { name: name.trim(), emoji: emoji.trim() || null, productIds: chosen }),
      `Підбірку «${name.trim()}» збережено.`,
    );
    if (ok) onClose();
  };
  const setActive = async (isActive: boolean) => {
    if (await run(() => api.patch(`/api/admin/collections/${c.id}`, { isActive }), isActive ? "Підбірку показано клієнтам." : "Підбірку приховано.")) onClose();
  };
  return (
    <Sheet
      open
      title={`${c.emoji ? `${c.emoji} ` : ""}${c.name.uk ?? ""}`}
      onClose={onClose}
      footer={
        <div className="space-y-2 pb-3">
          <Button block loading={busy} disabled={name.trim().length < 2} onClick={save}>Зберегти · костюмів {chosen.length}</Button>
          <Button block variant="ghost" disabled={busy} onClick={() => setActive(!c.isActive)}>
            {c.isActive ? "Приховати від клієнтів" : "Показати клієнтам"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-[4.5rem_1fr] gap-2">
          <Field label="Значок"><TextInput aria-label="Значок" value={emoji} onChange={(e) => setEmoji(e.target.value)} /></Field>
          <Field label="Назва"><TextInput aria-label="Назва" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        </div>
        <p className="px-1 text-sm text-hint">Відмітьте костюми. Порядок у стрічці — як ви їх відмічали; чернетки з’являться в підбірці, коли ви їх опублікуєте.</p>
        <ul className="space-y-2">
          {products.map((p) => {
            const index = chosen.indexOf(p.id);
            return (
              <li key={p.id}>
                <label className={cx("flex items-center gap-3 rounded-2xl bg-section p-2", index >= 0 && "ring-1 ring-accent")}>
                  <input type="checkbox" className="h-5 w-5 shrink-0 accent-[var(--brand)]" checked={index >= 0} onChange={() => toggle(p.id)} />
                  <Photo url={p.coverUrl} alt="" className="h-14 w-11 shrink-0 rounded-xl" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{pick(p.name, "uk")}</span>
                    <span className="block text-xs text-hint">{p.sku}{p.status !== "PUBLISHED" ? " · чернетка" : ""}</span>
                  </span>
                  {index >= 0 && <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-bold text-white">{index + 1}</span>}
                </label>
              </li>
            );
          })}
        </ul>
      </div>
    </Sheet>
  );
}
