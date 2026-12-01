"use client";

import Link from "next/link";
import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { formatDate, formatDateTime, formatMoney } from "@/client/format";
import { confirmDialog, haptic } from "@/client/telegram";
import { useFetch } from "@/client/use-fetch";
import { IconMegaphone } from "@/ui/icons";
import { Badge, Button, Card, Chip, EmptyState, ErrorState, Notice, Row, Section, Skeleton, TextArea, TextInput } from "@/ui/kit";
import { BookingStatusBadge } from "@/ui/status";
import { AdminShell, useMe } from "./admin";
import { AccessDenied, TtnCover, type WaybillDraft } from "./admin-panel";

/**
 * Customer base and broadcasts for the owner (stage 6C, D-058). Everything here needs the
 * customers.view / broadcast.send permissions (owner by default); the server checks them again.
 */

type CustomerRow = {
  id: string; name: string; username: string | null; phone: string | null; phoneVerified: boolean; subscribed: boolean;
  botBlocked: boolean; source: string; profileCompleted: boolean; bookings: number; inGroup: boolean; createdAt: string;
};
type CustomersPage = { customers: CustomerRow[]; total: number; pageSize: number; counts: Record<"all" | "subscribed" | "group" | "bookings", number> };

const SOURCE: Record<string, string> = { BOT: "бот", MINI_APP: "Mini App", GROUP: "група" };
/** «Where from» in the list: «з бота», «з Mini App», «з групи». */
const FROM: Record<string, string> = { BOT: "з бота", MINI_APP: "з Mini App", GROUP: "з групи" };
const FILTERS = [["all", "Усі"], ["subscribed", "Підписані"], ["group", "З групи"], ["bookings", "З бронюваннями"]] as const;

export function AdminCustomersScreen() {
  return (
    <AdminShell title="Клієнти">
      <CustomersBody />
    </AdminShell>
  );
}

function CustomersBody() {
  const me = useMe();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [pages, setPages] = useState(1);
  const search = q.trim().length >= 2 ? `&q=${encodeURIComponent(q.trim())}` : "";
  const first = useFetch<CustomersPage>(me?.can.customers ? `/api/admin/customers?filter=${filter}${search}` : null);
  if (!me) return null;
  if (!me.can.customers) return <AccessDenied text="Базу клієнтів бачить власник." />;
  return (
    <div className="space-y-4">
      {me.can.broadcasts && (
        <Link href="/admin/broadcasts" className="flex items-center gap-3 rounded-3xl bg-accent-soft p-4 font-semibold text-accent active:scale-[0.99]">
          <IconMegaphone className="h-6 w-6" />
          Розсилки клієнтам
          <span className="ml-auto text-sm font-normal">{first.data ? `${first.data.counts.subscribed} підписаних` : ""} ›</span>
        </Link>
      )}
      <TextInput value={q} onChange={(e) => { setQ(e.target.value); setPages(1); }} placeholder="Пошук: імʼя, телефон, @username" />
      <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
        {FILTERS.map(([f, label]) => (
          <Chip key={f} active={filter === f} onClick={() => { setFilter(f); setPages(1); }}>
            {label}{first.data ? ` · ${first.data.counts[f]}` : ""}
          </Chip>
        ))}
      </div>
      {first.error && <ErrorState onRetry={first.reload} />}
      {!first.data && !first.error && <Skeleton className="h-40" />}
      {first.data?.total === 0 && (
        <EmptyState title="Поки порожньо" text="Клієнти з'являться, коли напишуть боту, забронюють костюм або вступлять у групу з ботом." />
      )}
      {first.data && (
        <ul className="space-y-3">
          {first.data.customers.map((c) => <CustomerItem key={c.id} c={c} />)}
          {Array.from({ length: pages - 1 }, (_, i) => (
            <MorePage key={i + 1} page={i + 1} filter={filter} search={search} />
          ))}
        </ul>
      )}
      {first.data && first.data.total > pages * first.data.pageSize && (
        <Button variant="secondary" block onClick={() => setPages((p) => p + 1)}>Показати ще</Button>
      )}
    </div>
  );
}

function MorePage({ page, filter, search }: { page: number; filter: string; search: string }) {
  const res = useFetch<CustomersPage>(`/api/admin/customers?filter=${filter}${search}&page=${page}`);
  if (!res.data) return <Skeleton className="h-20" />;
  return <>{res.data.customers.map((c) => <CustomerItem key={c.id} c={c} />)}</>;
}

function CustomerItem({ c }: { c: CustomerRow }) {
  return (
    <li>
      <Link href={`/admin/customers/${c.id}`} className="block rounded-3xl bg-section p-4 active:scale-[0.99]">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">{c.name || "Без імені"}</span>
          {c.subscribed ? <Badge tone="ok">🔔 підписаний</Badge> : c.botBlocked ? <Badge tone="danger">заблокував бота</Badge> : null}
        </div>
        <p className="mt-1 text-sm">
          {c.phone ? `${c.phone}${c.phoneVerified ? " ✓" : ""}` : "телефону немає"}
          {c.username ? ` · @${c.username}` : ""}
        </p>
        <p className="text-xs text-hint">
          {[FROM[c.source] ?? c.source, c.inGroup ? "у групі" : null, c.profileCompleted ? "анкета ✓" : null,
            c.bookings ? `бронювань: ${c.bookings}` : null, formatDate(c.createdAt)].filter(Boolean).join(" · ")}
        </p>
      </Link>
    </li>
  );
}

// ───────────────────────────── Customer card ─────────────────────────────

type CustomerCard = {
  customer: {
    id: string; name: string; profileFirstName: string | null; profileLastName: string | null; telegramName: string | null;
    username: string | null; phone: string | null; phoneVerified: boolean; bookingPhone: string | null; marketingConsent: boolean;
    marketingConsentAt: string | null; botBlockedAt: string | null; source: string; profileCompletedAt: string | null; createdAt: string;
  };
  groups: Array<{ title: string | null; status: string; joinedAt: string | null; leftAt: string | null }>;
  bookings: Array<{
    id: string; number: string; kind: "RENTAL" | "SALE"; status: string; startDate: string; endDate: string; pickupAt: string | null; returnAt: string | null;
    totalDue: number | null; deliveryMethod: string;
    /** Nova Poshta orders: the TTN card (D-074). */
    ttn: { number: string | null; filled: boolean } | null;
  }>;
  /** What the customer typed at checkout in the latest order (D-074). */
  checkout: {
    number: string; at: string; contactName: string; contactPhone: string; deliveryMethod: string;
    recipient: { name: string | null; phone: string | null; city: string | null; warehouse: string | null } | null;
  } | null;
  consentHistory: Array<{ consent: boolean; at: string; via: string | null }>;
  /** The TTN card of the latest Nova Poshta order still to be sent — already filled (D-074). */
  ttnCard: { bookingId: string; number: string; draft: WaybillDraft } | null;
};

const VIA: Record<string, string> = {
  checkout: "оформлення замовлення", questionnaire: "анкета", command: "команда", profile: "профіль", broadcast_button: "кнопка в розсилці",
};

export function AdminCustomerScreen({ id }: { id: string }) {
  return (
    <AdminShell title="Клієнт" back>
      <CustomerCardBody id={id} />
    </AdminShell>
  );
}

function CustomerCardBody({ id }: { id: string }) {
  const me = useMe();
  const res = useFetch<CustomerCard>(me?.can.customers ? `/api/admin/customers/${id}` : null);
  if (!me) return null;
  if (!me.can.customers) return <AccessDenied text="Базу клієнтів бачить власник." />;
  if (res.error) return <ErrorState text={res.error.code === "NOT_FOUND" ? "Клієнта не знайдено або дані видалено на його прохання." : undefined} onRetry={res.reload} />;
  if (!res.data) return <Skeleton className="h-64" />;
  const { customer: c, groups, bookings, consentHistory, checkout, ttnCard } = res.data;
  const phone = c.phone ?? c.bookingPhone;
  return (
    <div className="space-y-4">
      <Card className="space-y-2">
        <p className="text-lg font-bold">{c.name || "Без імені"}</p>
        {c.botBlockedAt && <Notice tone="warn">Клієнт заблокував бота — повідомлення не доходять.</Notice>}
        <Row label="Телефон" value={phone ? <a className="text-link" href={`tel:${phone}`}>{phone}{c.phoneVerified ? " ✓" : ""}</a> : "—"} />
        {!c.phone && c.bookingPhone && <p className="text-xs text-hint">Телефон узято з бронювання (анкету не заповнено).</p>}
        {c.username && <Row label="Telegram" value={<a className="text-link" href={`https://t.me/${c.username}`}>@{c.username}</a>} />}
        {c.telegramName && c.telegramName !== c.name && <Row label="Імʼя в Telegram" value={c.telegramName} />}
        <Row label="Звідки" value={SOURCE[c.source] ?? c.source} />
        <Row label="Анкета" value={c.profileCompletedAt ? `заповнена ${formatDate(c.profileCompletedAt)}` : "не заповнена"} />
        <Row label="З нами з" value={formatDate(c.createdAt)} />
      </Card>
      {checkout && (
        <Section title="Дані з оформлення">
          <Card className="space-y-1">
            <p className="pb-1 text-xs text-hint">Що клієнт указав, натиснувши «Забронювати» / «Купити» ({checkout.number}, {formatDate(checkout.at)}).</p>
            <Row label="Імʼя" value={checkout.contactName} />
            <Row label="Телефон" value={<a className="text-link" href={`tel:${checkout.contactPhone}`}>{checkout.contactPhone}</a>} />
            {checkout.recipient ? (
              <>
                <Row label="Отримувач НП" value={[checkout.recipient.name, checkout.recipient.phone].filter(Boolean).join(", ") || "—"} />
                <Row label="Місто, відділення" value={[checkout.recipient.city, checkout.recipient.warehouse].filter(Boolean).join(", ") || "—"} />
              </>
            ) : (
              <Row label="Отримання" value="самовивіз" />
            )}
          </Card>
        </Section>
      )}
      {ttnCard && (
        // Ready by itself from the checkout data, like «Дані з оформлення» (owner 01.12.2026, D-074).
        <Section title={`Картка ТТН · ${ttnCard.number}`}>
          <div className="space-y-2">
            <TtnCover d={ttnCard.draft} />
            <Link href={`/admin/orders/${ttnCard.bookingId}/ttn`} className="block">
              <Button block variant="secondary">📦 Відкрити картку ТТН</Button>
            </Link>
          </div>
        </Section>
      )}
      <Section title="Розсилка">
        <Card className="space-y-2">
          <Row label="Новини та акції" value={c.marketingConsent ? "підписаний ✅" : "не підписаний"} strong />
          {consentHistory.map((h, i) => (
            <Row key={i} label={h.consent ? "✓ підписався" : "✗ відписався"} value={<span className="text-xs text-hint">{formatDateTime(h.at)}{h.via ? ` · ${VIA[h.via] ?? h.via}` : ""}</span>} />
          ))}
          <p className="text-xs text-hint">Згода зберігається з датою — це підтвердження для розсилок.</p>
        </Card>
      </Section>
      {groups.length > 0 && (
        <Section title="Групи">
          <Card>
            {groups.map((g, i) => (
              <Row key={i} label={g.title ?? "Група"} value={
                <span className="text-sm">{g.leftAt ? `вийшов ${formatDate(g.leftAt)}` : `у групі${g.joinedAt ? ` з ${formatDate(g.joinedAt)}` : ""}`}</span>
              } />
            ))}
          </Card>
        </Section>
      )}
      <Section title={`Бронювання · ${bookings.length}`}>
        {bookings.length === 0 ? (
          <Notice>Бронювань ще не було.</Notice>
        ) : (
          <ul className="space-y-3">
            {bookings.map((b) => (
              <li key={b.id}>
                <div className="rounded-3xl bg-section p-4">
                  <Link href={`/admin/orders/${b.id}`} className="block active:opacity-70">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{b.kind === "SALE" ? "🛍 " : ""}{b.number}</span>
                      <BookingStatusBadge status={b.status} />
                    </div>
                    <p className="mt-1 text-sm text-hint">
                      {b.kind === "SALE"
                        ? `купівля · ${b.pickupAt ? formatDateTime(b.pickupAt) : formatDate(b.startDate)}`
                        : b.pickupAt && b.returnAt ? `${formatDateTime(b.pickupAt)} – ${formatDateTime(b.returnAt)}` : `${formatDate(b.startDate)} – ${formatDate(b.endDate)}`}
                      {b.totalDue != null ? ` · ${formatMoney(b.totalDue)}` : ""}
                    </p>
                  </Link>
                  {b.ttn && (
                    // The TTN card of this order, right from the client card (owner 01.12.2026, D-074).
                    <Link href={`/admin/orders/${b.id}/ttn`} className="mt-3 flex items-center justify-between gap-3 rounded-2xl bg-accent-soft px-3 py-2.5 active:opacity-70">
                      <span className="shrink-0 whitespace-nowrap font-semibold text-accent">📦 Картка ТТН</span>
                      <span className="text-right text-xs text-hint">
                        {b.ttn.number ? <span className="font-mono font-semibold text-fg">№ {b.ttn.number}</span> : b.ttn.filled ? "заповнена · номера ще немає" : "заповнити"}
                      </span>
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

// ───────────────────────────── Broadcasts ─────────────────────────────

type Segment = "SUBSCRIBERS" | "SUBSCRIBERS_WITH_BOOKINGS" | "SUBSCRIBERS_FROM_GROUP";
type BroadcastRow = {
  id: string; text: string; segment: Segment; withCatalogButton: boolean; recipients: number; createdAt: string; createdBy: string;
  stats: { sent: number; failed: number; pending: number; cancelled: number };
};
const SEGMENTS: Array<[Segment, string]> = [
  ["SUBSCRIBERS", "Усі підписані"],
  ["SUBSCRIBERS_WITH_BOOKINGS", "Підписані з бронюваннями"],
  ["SUBSCRIBERS_FROM_GROUP", "Підписані з групи"],
];
const MAX_LENGTH = 3500;
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `b-${Date.now()}-${Math.random()}`);

export function AdminBroadcastsScreen() {
  return (
    <AdminShell title="Розсилки" back>
      <BroadcastsBody />
    </AdminShell>
  );
}

function BroadcastsBody() {
  const me = useMe();
  const res = useFetch<{ broadcasts: BroadcastRow[]; recipients: Record<Segment, number> }>(me?.can.broadcasts ? "/api/admin/broadcasts" : null);
  if (!me) return null;
  if (!me.can.broadcasts) return <AccessDenied text="Розсилки робить власник." />;
  if (res.error) return <ErrorState onRetry={res.reload} />;
  if (!res.data) return <Skeleton className="h-64" />;
  return (
    <div className="space-y-5">
      <Compose recipients={res.data.recipients} onSent={res.reload} />
      <Section title="Історія">
        {res.data.broadcasts.length === 0 ? (
          <Notice>Розсилок ще не було.</Notice>
        ) : (
          <ul className="space-y-3">
            {res.data.broadcasts.map((b) => <BroadcastItem key={b.id} b={b} />)}
          </ul>
        )}
      </Section>
    </div>
  );
}

function Compose({ recipients, onSent }: { recipients: Record<Segment, number>; onSent: () => void }) {
  const [text, setText] = useState("");
  const [segment, setSegment] = useState<Segment>("SUBSCRIBERS");
  const [catalog, setCatalog] = useState(true);
  const [key, setKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const count = recipients[segment] ?? 0;
  const tooLong = text.trim().length > MAX_LENGTH;

  const send = async () => {
    if (!(await confirmDialog(`Надіслати повідомлення ${count} клієнтам? Скасувати після відправки не можна.`))) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.post<{ broadcast: { recipients: number }; duplicate: boolean }>("/api/admin/broadcasts", {
        text: text.trim(), segment, withCatalogButton: catalog, idempotencyKey: key,
      });
      haptic("success");
      setMsg({ tone: "ok", text: `✅ Поставлено в чергу: ${r.broadcast.recipients} отримувачів. Статистика — в історії нижче.` });
      setText("");
      setKey(newKey());
      onSent();
    } catch (e) {
      haptic("error");
      const err = e as ApiError;
      const noRecipients = (err.details as { reason?: string } | null)?.reason === "no_recipients";
      setMsg({ tone: "danger", text: noRecipients ? "Немає підписаних клієнтів для цієї аудиторії." : err.code === "FORBIDDEN" ? "⛔ Недостатньо прав." : "Не вдалося надіслати. Спробуйте ще раз." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Нова розсилка">
      <Card className="space-y-3">
        <TextArea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Текст повідомлення: новинка, акція, свято…" />
        <p className={tooLong ? "text-xs text-danger" : "text-xs text-hint"}>{text.trim().length} / {MAX_LENGTH}</p>
        <p className="text-sm text-hint">Кому:</p>
        <div className="flex flex-wrap gap-2">
          {SEGMENTS.map(([s, label]) => (
            <Chip key={s} active={segment === s} onClick={() => setSegment(s)}>{label} · {recipients[s] ?? 0}</Chip>
          ))}
        </div>
        <label className="flex items-center justify-between py-1 text-[15px]">
          Кнопка «Відкрити каталог»
          <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={catalog} onChange={(e) => setCatalog(e.target.checked)} />
        </label>
        {text.trim() && (
          <div className="rounded-2xl border border-line p-3">
            <p className="mb-2 text-xs uppercase tracking-wide text-hint">Так побачить клієнт</p>
            <p className="whitespace-pre-wrap text-[15px]">{text.trim()}</p>
            <div className="mt-3 grid gap-1.5">
              {catalog && <span className="rounded-xl bg-accent-soft py-2 text-center text-sm text-accent">🎭 Відкрити каталог</span>}
              <span className="rounded-xl bg-accent-soft py-2 text-center text-sm text-accent">🔕 Відписатися</span>
            </div>
          </div>
        )}
        {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
        <Button block loading={busy} disabled={!text.trim() || tooLong || count === 0} onClick={send}>
          {count === 0 ? "Немає підписаних отримувачів" : `Надіслати ${count} клієнтам`}
        </Button>
        <p className="text-xs text-hint">
          Отримають лише ті, хто погодився на новини в боті. У кожному повідомленні є кнопка «Відписатися».
          Повідомлення про бронювання завжди йдуть першими, розсилка — після них.
        </p>
      </Card>
    </Section>
  );
}

function BroadcastItem({ b }: { b: BroadcastRow }) {
  const segment = SEGMENTS.find(([s]) => s === b.segment)?.[1] ?? b.segment;
  return (
    <li>
      <Card className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="font-semibold">{formatDateTime(b.createdAt)}</span>
          <span className="text-hint">{b.createdBy}</span>
        </div>
        <p className="line-clamp-4 whitespace-pre-wrap text-[15px]">{b.text}</p>
        <p className="text-xs text-hint">{segment} · {b.recipients} отримувачів{b.withCatalogButton ? " · з кнопкою каталогу" : ""}</p>
        <div className="flex flex-wrap gap-2">
          <Badge tone="ok">надіслано {b.stats.sent}</Badge>
          {b.stats.pending > 0 && <Badge tone="accent">у черзі {b.stats.pending}</Badge>}
          {b.stats.failed > 0 && <Badge tone="danger">не доставлено {b.stats.failed}</Badge>}
          {b.stats.cancelled > 0 && <Badge tone="neutral">відписались до відправки {b.stats.cancelled}</Badge>}
        </div>
      </Card>
    </li>
  );
}
