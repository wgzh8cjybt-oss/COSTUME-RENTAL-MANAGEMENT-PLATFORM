"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState } from "react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { api, ApiError } from "@/client/api";
import { useApp, useTelegramBack } from "@/client/app-context";
import { dobyUk, formatDate, formatDateTime, formatMoney, pick } from "@/client/format";
import { useFetch } from "@/client/use-fetch";
import { confirmDialog, haptic } from "@/client/telegram";
import type { MessageKey } from "@/i18n/dictionaries";
import { IconBag, IconContacts, IconList, IconSettings, IconUsers } from "@/ui/icons";
import { BrandBar } from "@/ui/brand";
import { Badge, Button, Card, Chip, EmptyState, ErrorState, Field, InfoTip, Notice, Row, Section, Sheet, Skeleton, TextArea, TextInput, cx, useBrandName } from "@/ui/kit";
import { Photo } from "@/ui/photo";
import { BookingStatusBadge, DepositBadge, PaymentBadge } from "@/ui/status";
import { HELP } from "./admin-help";
import { AccessDenied, BusinessSettings, ControlProblems, LoginForm, type Me, OrderActions, type PanelBooking, ProfileCard, roleLabel, TeamBody, TtnCardPanel } from "./admin-panel";

/**
 * Owner / staff panel (stage 6B, D-057). Opened from the admin bot (menu button «Панель»).
 * Telegram not linked yet → login with the login/password issued by the owner.
 * Tabs by permission: orders (everyone), catalog, team, settings (profile for everyone).
 * Order actions call the same services as the admin bot.
 */
const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext)!;
const ReloadMeContext = createContext<() => void>(() => {});

const uah = (kopecks: number | null | undefined) => (kopecks == null ? "" : String(kopecks / 100));
const toKopecks = (v: string | undefined) => (v && v.trim() !== "" ? Math.round(Number(v.replace(",", ".")) * 100) : undefined);

function errorMessage(e: ApiError | null | undefined, t: (k: MessageKey) => string): string {
  if (!e) return "";
  if (e.code === "FORBIDDEN") return "⛔ Недостатньо прав.";
  if (e.code === "NOT_CONFIGURED") return "Сервіс ще не налаштовано.";
  if (e.code === "CONFLICT") return "Такий SKU або розмір уже існує.";
  if (e.code === "VALIDATION" && (e.details as { reason?: string } | null)?.reason === "price_required") {
    return "Спершу вкажіть ціну за добу й завдаток та натисніть «Зберегти».";
  }
  if (e.code === "VALIDATION") return "Перевірте поля форми.";
  return t(`error.${e.code}` as MessageKey) ?? e.message;
}

/** «Марія · Працівник»; the owner account is named «Власник» by default — no «Власник · Власник». */
function whoAmI(staff: { name: string; role: string; permissions: string[] }): string {
  const role = roleLabel(staff.role, staff.permissions);
  return staff.name.trim().toLowerCase() === role.toLowerCase() ? role : `${staff.name} · ${role}`;
}

export function AdminShell({ title, back, children }: { title: string; back?: boolean; children: React.ReactNode }) {
  const { inTelegram } = useApp();
  const brand = useBrandName();
  const pathname = usePathname();
  useTelegramBack(Boolean(back));
  const me = useFetch<Me>(inTelegram ? "/api/admin/me" : null);

  let body: React.ReactNode = children;
  if (!inTelegram) body = <Notice tone="warn">Відкрийте панель з адмін-бота (кнопка «Панель»).</Notice>;
  else if (me.error) {
    body =
      me.error.code === "FORBIDDEN" ? (
        <LoginForm onDone={me.reload} />
      ) : me.error.code === "NOT_CONFIGURED" ? (
        <Notice tone="warn">Адмін-бот ще не підключено на сервері.</Notice>
      ) : (
        <ErrorState onRetry={me.reload} />
      );
  } else if (!me.data) body = <Skeleton className="h-40" />;

  const tabs = [
    { href: "/admin", label: "Замовлення", icon: IconList, show: true },
    { href: "/admin/catalog", label: "Каталог", icon: IconBag, show: Boolean(me.data?.can.catalog) },
    { href: "/admin/customers", label: "Клієнти", icon: IconContacts, show: Boolean(me.data?.can.customers) },
    { href: "/admin/team", label: "Команда", icon: IconUsers, show: Boolean(me.data?.can.staff) },
    { href: "/admin/settings", label: "Налаштування", icon: IconSettings, show: true },
  ].filter((t) => t.show);
  const showNav = Boolean(me.data) && !me.error;

  return (
    <ReloadMeContext.Provider value={me.reload}>
    <MeContext.Provider value={me.error ? null : (me.data ?? null)}>
      <div className="mx-auto min-h-dvh max-w-xl bg-surface px-4 pb-28 pt-3">
        <BrandBar
          name={brand}
          label="Панель"
          right={showNav && me.data ? <span className="max-w-[45%] truncate text-right text-xs text-hint">{whoAmI(me.data.staff)}</span> : undefined}
        />
        <header className="mb-4">
          <h1 className="font-display text-[24px] font-bold leading-tight">{me.error?.code === "FORBIDDEN" ? "Вхід" : title}</h1>
        </header>
        {body}
        {showNav && (
          <nav style={{ height: "var(--tabbar-h)" }} className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/95 backdrop-blur">
            <ul className="mx-auto grid max-w-xl pt-1.5" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
              {tabs.map(({ href, label, icon: Icon }) => {
                const active =
                  href === "/admin" ? pathname === "/admin" || pathname.startsWith("/admin/orders")
                    : href === "/admin/customers" ? pathname.startsWith(href) || pathname.startsWith("/admin/broadcasts")
                      : href === "/admin/catalog" ? pathname.startsWith(href) || pathname.startsWith("/admin/categories") || pathname.startsWith("/admin/collections")
                      : pathname.startsWith(href);
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      className={cx(
                        "flex flex-col items-center gap-0.5 py-1 font-medium",
                        tabs.length > 4 ? "text-[10px] tracking-tight" : "text-[11px]",
                        active ? "text-accent" : "text-hint",
                      )}
                    >
                      <Icon className="h-6 w-6" />
                      {label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
      </div>
    </MeContext.Provider>
    </ReloadMeContext.Provider>
  );
}

// ───────────────────────────── Orders ─────────────────────────────

type BookingRow = {
  id: string; number: string; kind: "RENTAL" | "SALE"; status: string; paymentStatus: string; contactName: string; deliveryMethod: string;
  startDate: string; endDate: string; pickupAt: string | null; returnAt: string | null; totalDue: number;
};

/** A purchase (D-066): when it is handed over — the pickup time or the day the parcel arrives. */
/** A purchase: the pickup time, «not chosen» for a pickup without one (D-090), or the day the parcel arrives. */
const handoverOf = (b: { pickupAt: string | null; startDate: string; deliveryMethod?: string }) =>
  b.pickupAt ? formatDateTime(b.pickupAt) : b.deliveryMethod === "PICKUP" ? "час не обрано — узгодьте з клієнтом" : formatDate(b.startDate);

function KindTag({ kind }: { kind: "RENTAL" | "SALE" }) {
  return kind === "SALE" ? <Badge tone="ok">🛍 Купівля</Badge> : null;
}

const GROUPS = [
  ["new", "Нові"], ["ttn", "📦 ТТН"], ["toShip", "До видачі"], ["active", "Активні"], ["returns", "Повернення"], ["overdue", "Прострочені"],
  ["inspection", "Перевірка"],
] as const;

/** What a TTN card still lacks, in words (D-074). */
const TTN_MISSING: Record<string, string> = {
  "recipient.name": "ПІБ одержувача", "recipient.phone": "телефон одержувача", "recipient.city": "місто", "recipient.warehouse": "відділення",
  "sender.name": "відправник", "sender.phone": "відправник", "sender.city": "відправник", "sender.warehouse": "відправник",
  payer: "платник", declaredValue: "вартість", sendDate: "дата", "parcel.weight": "вага", "parcel.seats": "місця",
};
const missingText = (keys: string[]) => [...new Set(keys.map((k) => TTN_MISSING[k] ?? k))].join(", ");

type TtnRow = { id: string; number: string; kind: "RENTAL" | "SALE"; contactName: string; sendDate: string | null; city: string | null; warehouse: string | null; missing: string[] };

/** «📦 ТТН»: Nova Poshta orders still to be sent, each with its TTN card — ready, or what it lacks. */
function TtnList() {
  const query = useFetch<{ cards: TtnRow[] }>("/api/admin/ttn");
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data) return <Skeleton className="h-28" />;
  if (query.data.cards.length === 0) return <EmptyState title="Немає ТТН до створення" text="Тут з’являються замовлення з Новою Поштою, які ще не відправлено." />;
  return (
    <ul className="space-y-3">
      {query.data.cards.map((c) => (
        <li key={c.id}>
          <Link href={`/admin/orders/${c.id}/ttn`} className="block rounded-3xl bg-section p-4 active:scale-[0.99]">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-bold">{c.number} <KindTag kind={c.kind} /></span>
              {c.missing.length === 0 ? <Badge tone="ok">готова</Badge> : <Badge tone="warn">заповнити</Badge>}
            </div>
            <p className="mt-1 truncate text-[15px]">{c.contactName}</p>
            <p className="text-sm text-hint">
              {c.sendDate ? `відправити ${formatDate(c.sendDate)} · ` : ""}{[c.city, c.warehouse].filter(Boolean).join(", ") || "адреса не вказана"}
            </p>
            {c.missing.length > 0 && <p className="mt-1 text-xs text-warn">Не вистачає: {missingText(c.missing)}</p>}
          </Link>
        </li>
      ))}
    </ul>
  );
}

const periodOf = (b: { pickupAt: string | null; returnAt: string | null; startDate: string; endDate: string }) =>
  b.pickupAt && b.returnAt ? `${formatDateTime(b.pickupAt)} – ${formatDateTime(b.returnAt)}` : `${formatDate(b.startDate)} – ${formatDate(b.endDate)}`;

export function AdminOrdersScreen() {
  return (
    <AdminShell title="Замовлення">
      <OrdersBody />
    </AdminShell>
  );
}

function OrdersBody() {
  const me = useMe();
  const [group, setGroup] = useState<string>("new");
  const [q, setQ] = useState("");
  const ttn = !q.trim() && group === "ttn";
  const query = useFetch<{ bookings: BookingRow[] }>(me && !ttn ? (q.trim().length >= 2 ? `/api/admin/bookings?q=${encodeURIComponent(q.trim())}` : `/api/admin/bookings?group=${group}`) : null);
  if (!me) return null;
  return (
    <div className="space-y-4">
      {/* Failed hand-over checks — the owner sees them first (D-092). */}
      {me.can.staff && <ControlProblems />}
      <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="Пошук: номер, імʼя, телефон, SKU, ТТН" />
      {!q && (
        <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
          {GROUPS.map(([g, label]) => (
            <Chip key={g} active={group === g} onClick={() => setGroup(g)}>{label}</Chip>
          ))}
        </div>
      )}
      {ttn && <TtnList />}
      {query.error && <ErrorState onRetry={query.reload} />}
      {query.loading && <Skeleton className="h-28" />}
      {query.data?.bookings.length === 0 && <EmptyState title="Порожньо" text="Тут немає замовлень." />}
      <ul className="space-y-3">
        {query.data?.bookings.map((b) => (
          <li key={b.id}>
            <Link href={`/admin/orders/${b.id}`} className="block rounded-3xl bg-section p-4 active:scale-[0.99]">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-bold">{b.number} <KindTag kind={b.kind} /></span>
                <BookingStatusBadge status={b.status} />
              </div>
              <p className="mt-1 text-sm">{b.contactName} · {b.deliveryMethod === "PICKUP" ? "самовивіз" : "Нова Пошта"}</p>
              <p className="text-sm text-hint">{b.kind === "SALE" ? `отримання ${handoverOf(b)}` : periodOf(b)}</p>
              <div className="mt-2 flex items-center justify-between">
                <PaymentBadge status={b.paymentStatus} />
                <span className="font-semibold tabular-nums">{formatMoney(b.totalDue)}</span>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

const CARD_STATUS: Record<string, string> = {
  created: "очікує оплати", processing: "обробляється", hold: "заблоковано", success: "оплачено ✅",
  failure: "не пройшла", reversed: "повернено", expired: "не оплачено", removed: "замінено новим рахунком",
};

type BookingCard = BookingRow & {
  paymentIntents?: Array<{ amount: number; purpose: string; status: string; createdAt: string }>;
  depositStatus: string; contactPhone: string; billableDays: number; rentAmount: number; depositAmount: number; prepaymentAmount: number; comment: string | null;
  saleAmount: number;
  customer: { username: string | null; botBlockedAt: string | null };
  items: Array<{
    quantity: number; depositAmount: number; saleAmount: number; product: { name: unknown; sku: string }; variant: { sizeLabel: string };
    units: Array<{ unit: { inventoryNumber: string; state: string } }>;
  }>;
  delivery: { pickupAddress: string | null; city: string | null; warehouse: string | null; recipientName: string | null; recipientPhone: string | null; waybills: Array<{ direction: string; number: string }> } | null;
};
type OrderData = Omit<PanelBooking, "booking"> & {
  booking: BookingCard;
  /** The other order from the same cart (rental + purchase, D-066). */
  linked?: Array<{ id: string; number: string; kind: "RENTAL" | "SALE"; status: string }>;
};

/** «Картка ТТН» on its own page (owner 01.12.2026: «готова и заполнена отдельно, как клиентская», D-074). */
export function AdminTtnScreen({ id }: { id: string }) {
  return (
    <AdminShell title="Картка ТТН" back>
      <TtnBody id={id} />
    </AdminShell>
  );
}

function TtnBody({ id }: { id: string }) {
  const me = useMe();
  const query = useFetch<OrderData>(me ? `/api/admin/bookings/${id}` : null);
  const [fresh, setFresh] = useState<OrderData | null>(null);
  const data = fresh && fresh.booking.id === id ? fresh : query.data;
  if (!me) return null;
  if (query.error && !data) return <ErrorState onRetry={query.reload} />;
  if (!data) return <Skeleton className="h-64" />;
  const b = data.booking;
  return (
    <div className="space-y-4">
      <Card className="space-y-1">
        <Row label="Замовлення" value={<Link href={`/admin/orders/${b.id}`} className="font-semibold text-link">{b.number}</Link>} />
        <Row label="Клієнт" value={b.contactName} />
        <Row label="Телефон" value={<a className="text-link" href={`tel:${b.contactPhone}`}>{b.contactPhone}</a>} />
      </Card>
      {data.waybillDraft ? (
        <TtnCardPanel data={data as unknown as PanelBooking} onChange={(d) => setFresh(d as unknown as OrderData)} />
      ) : (
        <EmptyState
          title="Картки ТТН немає"
          text={b.deliveryMethod === "PICKUP" ? "Це самовивіз — ТТН не потрібна." : "Замовлення вже закрите — номери ТТН є в картці замовлення."}
        />
      )}
    </div>
  );
}

export function AdminOrderScreen({ id }: { id: string }) {
  return (
    <AdminShell title="Замовлення" back>
      <OrderBody id={id} />
    </AdminShell>
  );
}

function OrderBody({ id }: { id: string }) {
  const me = useMe();
  const query = useFetch<OrderData>(me ? `/api/admin/bookings/${id}` : null);
  // Fresh card returned by an action; replaced by the next GET (reload) when the URL changes.
  const [fresh, setFresh] = useState<OrderData | null>(null);
  const data = fresh && fresh.booking.id === id ? fresh : query.data;
  // Opened as «📦 Картка ТТН» (client card, admin bot): straight to the TTN card (D-074).
  const loaded = Boolean(data);
  useEffect(() => {
    if (!loaded || !new URLSearchParams(window.location.search).has("ttn")) return;
    const t = setTimeout(() => document.getElementById("ttn")?.scrollIntoView({ behavior: "smooth", block: "start" }), 150);
    return () => clearTimeout(t);
  }, [loaded]);
  if (!me) return null;
  if (query.error && !data) return <ErrorState onRetry={query.reload} />;
  if (!data) return <Skeleton className="h-64" />;
  return (
    <div className="space-y-4">
      <OrderSummary data={data} />
      <OrderActions data={data as unknown as PanelBooking} onChange={(d) => setFresh(d as unknown as OrderData)} />
    </div>
  );
}

function OrderSummary({ data }: { data: OrderData }) {
  const { locale } = useApp();
  const { booking: b, balances } = data;
  const sale = b.kind === "SALE";
  const out = b.delivery?.waybills.find((w) => w.direction === "OUTBOUND");
  const back = b.delivery?.waybills.find((w) => w.direction === "RETURN");
  return (
    <>
      <Card className="space-y-2">
        <p className="text-lg font-bold">{b.number}</p>
        <div className="flex flex-wrap gap-2">
          <KindTag kind={b.kind} />
          <BookingStatusBadge status={b.status} />
          <PaymentBadge status={b.paymentStatus} />
          {!sale && <DepositBadge status={b.depositStatus} />}
        </div>
        <Row label="Клієнт" value={`${b.contactName}${b.customer.username ? ` (@${b.customer.username})` : ""}`} />
        <Row label="Телефон" value={<a className="text-link" href={`tel:${b.contactPhone}`}>{b.contactPhone}</a>} />
        {sale ? (
          <Row label="Отримання" value={handoverOf(b)} />
        ) : (
          <Row label="Період" value={`${periodOf(b)} · ${b.billableDays} ${dobyUk(b.billableDays)}`} />
        )}
        {(data.linked ?? []).map((o) => (
          <Notice key={o.id}>
            🔗 Разом із {o.kind === "SALE" ? "купівлею" : "орендою"}{" "}
            <Link href={`/admin/orders/${o.id}`} className="font-semibold text-link">{o.number}</Link> — видати разом.
          </Notice>
        ))}
        {b.customer.botBlockedAt && <Notice tone="warn">Клієнт заблокував бота — сповіщення не доходять.</Notice>}
      </Card>
      <Section title="Костюми">
        <Card>
          {b.items.map((i, k) => (
            <div key={k} className="py-1.5">
              <div className="flex items-baseline justify-between gap-3">
                <span>{pick(i.product.name, locale)} · {i.variant.sizeLabel}{i.quantity > 1 ? ` × ${i.quantity}` : ""}</span>
                <span className="text-right text-sm text-hint tabular-nums">{sale ? formatMoney(i.saleAmount) : `завдаток ${formatMoney(i.depositAmount)}`}</span>
              </div>
              {i.units.length > 0 && <p className="text-sm text-hint">{i.units.map((u) => u.unit.inventoryNumber).join(", ")}</p>}
            </div>
          ))}
        </Card>
      </Section>
      <Section title="Отримання">
        <Card>
          {b.deliveryMethod === "PICKUP" ? (
            <Row label="Самовивіз" value={b.delivery?.pickupAddress ?? <span className="text-warn">адресу ще не надіслано</span>} />
          ) : (
            <>
              <Row label="Нова Пошта" value={[b.delivery?.city, b.delivery?.warehouse].filter(Boolean).join(", ")} />
              <Row label="Отримувач" value={[b.delivery?.recipientName, b.delivery?.recipientPhone].filter(Boolean).join(", ")} />
              <Row label="ТТН" value={out?.number ?? "—"} />
              {!sale && <Row label="ТТН повернення" value={back?.number ?? "—"} />}
            </>
          )}
        </Card>
      </Section>
      <Section title="Розрахунок">
        <Card>
          {sale ? <Row label="Купівля" value={formatMoney(b.saleAmount)} /> : <Row label="Оренда" value={formatMoney(b.rentAmount)} />}
          {!sale && <Row label="Завдаток" value={formatMoney(b.depositAmount)} />}
          {b.prepaymentAmount > 0 && (
            <Row
              label="Передоплата"
              value={`${formatMoney(b.prepaymentAmount)} · ${data.actions.suggested.prepayment > 0 ? `очікуємо ${formatMoney(data.actions.suggested.prepayment)}` : "отримано ✅"}`}
            />
          )}
          <Row label="Разом" value={formatMoney(b.totalDue)} strong />
          {balances && (
            <>
              <Row label="Сплачено" value={`${formatMoney(balances.netPaid)} з ${formatMoney(balances.charged)}`} />
              {!sale && <Row label="Завдаток на руках" value={formatMoney(balances.depositHeld)} />}
            </>
          )}
          {(b.paymentIntents ?? []).filter((i) => i.status !== "removed").map((i, k) => (
            <Row
              key={k}
              label={`💳 Карткою, ${i.purpose === "PREPAYMENT" ? "передоплата" : "оплата"} · ${formatDateTime(i.createdAt)}`}
              value={`${formatMoney(i.amount)} · ${CARD_STATUS[i.status] ?? i.status}`}
            />
          ))}
        </Card>
      </Section>
      {b.comment && <Notice>💬 {b.comment}</Notice>}
    </>
  );
}

// ───────────────────────────── Team & settings ─────────────────────────────

export function AdminTeamScreen() {
  return (
    <AdminShell title="Команда">
      <TeamGate />
    </AdminShell>
  );
}

function TeamGate() {
  const me = useMe();
  if (!me) return null;
  if (!me.can.staff) return <AccessDenied text="Команду налаштовує власник." />;
  return <TeamBody />;
}

export function AdminSettingsScreen() {
  return (
    <AdminShell title="Налаштування">
      <SettingsBody />
    </AdminShell>
  );
}

function SettingsBody() {
  const me = useMe();
  const reloadMe = useContext(ReloadMeContext);
  if (!me) return null;
  return (
    <div className="space-y-5">
      <Section title="Мій профіль">
        <ProfileCard me={me} onLogout={reloadMe} />
      </Section>
      {me.can.settings ? (
        <BusinessSettings />
      ) : (
        <Notice>Ціни, правила оренди, самовивіз і нагадування змінює власник.</Notice>
      )}
    </div>
  );
}

// ───────────────────────────── Catalog ─────────────────────────────

type ProductRow = {
  id: string; sku: string; name: unknown; status: string; isInflatable: boolean;
  /** Null in a draft whose price the owner has not set yet (D-071). */
  dayPrice: number | null; deposit: number | null; prepayment: number; salePrice: number | null;
  sizes: string[]; units: number; unitsAvailable: number; stock: number; coverUrl: string | null;
};

const STATUS_LABEL: Record<string, string> = { DRAFT: "Чернетка", PUBLISHED: "Опубліковано", ARCHIVED: "Архів" };

export function AdminCatalogScreen() {
  return (
    <AdminShell title="Каталог">
      <CatalogBody />
    </AdminShell>
  );
}

function CatalogBody() {
  const me = useMe();
  const { locale } = useApp();
  const query = useFetch<{ products: ProductRow[] }>(me?.can.catalog ? "/api/admin/products" : null);
  if (!me) return null;
  if (!me.can.catalog) return <EmptyState title="Немає доступу" text="Каталог доступний власнику." />;
  return (
    <div className="space-y-4">
      <StarterCatalog onAdded={query.reload} />
      <Link href="/admin/catalog/new" className="block"><Button block>➕ Новий костюм</Button></Link>
      <div className="grid grid-cols-2 gap-2">
        <Link href="/admin/categories" className="block"><Button block variant="secondary">🏷 Категорії</Button></Link>
        <Link href="/admin/collections" className="block"><Button block variant="secondary">✨ Підбірки</Button></Link>
      </div>
      {query.error && <ErrorState onRetry={query.reload} />}
      {query.loading && <Skeleton className="h-40" />}
      {query.data?.products.length === 0 && (
        <EmptyState
          title="Каталог порожній"
          text="Натисніть «➕ Новий костюм»: назва, ціна за добу, завдаток, «Чим більше — тим вигідніше», потім фото й екземпляри. Усе це одразу бачать клієнти в Mini App."
        />
      )}
      <ul className="space-y-3">
        {query.data?.products.map((p) => (
          <li key={p.id}>
            <Link href={`/admin/catalog/${p.id}`} className="flex gap-3 rounded-3xl bg-section p-3 active:scale-[0.99]">
              <Photo url={p.coverUrl} alt={pick(p.name, locale)} className="h-20 w-16 shrink-0 rounded-2xl" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">{pick(p.name, locale)}</p>
                <p className="text-sm text-hint">
                  {p.sku} · {p.dayPrice === null ? <span className="text-warn">ціна не вказана</span> : p.dayPrice === 0 ? <span className="text-warn">0 ₴ — вкажіть ціну</span> : `${formatMoney(p.dayPrice)} / доба`}
                  {p.deposit !== null ? ` · завдаток ${formatMoney(p.deposit)}` : ""}
                  {p.prepayment > 0 ? ` · передоплата ${formatMoney(p.prepayment)}` : ""}
                  {p.salePrice !== null ? ` · продаж ${formatMoney(p.salePrice)}` : ""}
                </p>
                <p className="text-sm text-hint">Розміри: {p.sizes.join(", ") || "—"}</p>
                <p className="text-sm">
                  Загальна кількість: <b className="whitespace-nowrap">{p.stock} шт.</b>
                  {p.stock > 0 ? <span className="text-hint"> · вільно зараз {p.unitsAvailable}</span> : <span className="text-warn"> — додайте в картці</span>}
                </p>
                <Badge tone={p.status === "PUBLISHED" ? "ok" : "neutral"}>{STATUS_LABEL[p.status]}</Badge>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

type StarterItem = { n: number; sku: string; name: string; inflatable: boolean; photos: number; exists: boolean; similar: string | null; thumb: string | null };

/**
 * The owner's own costumes from the photos sent in the chat (D-071): one tap adds them as drafts with
 * photos; prices, deposit, units and sizes are then filled in each costume. Hidden once all are added.
 */
function StarterCatalog({ onAdded }: { onAdded: () => void }) {
  const { t } = useApp();
  const query = useFetch<{ items: StarterItem[]; storage: boolean }>("/api/admin/catalog/starter");
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const items = query.data?.items ?? [];
  const left = items.filter((i) => !i.exists);
  if (!query.data) return null;
  if (left.length === 0 && !msg) {
    // All of the owner's costumes are in: a one-line check instead of the card (owner: «перепроверь»).
    return <p className="px-1 text-sm text-hint">✓ Ваші костюми з фото: усі {items.length} у каталозі ({items.reduce((n, i) => n + i.photos, 0)} фото).</p>;
  }
  // Ticked by default, except what looks like a costume the owner already made by hand.
  const chosen = picked ?? Object.fromEntries(left.map((i) => [i.sku, !i.similar]));
  const skus = left.filter((i) => chosen[i.sku]).map((i) => i.sku);
  const add = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.post<{ created: Array<{ sku: string }>; skipped: string[] }>("/api/admin/catalog/starter", { skus });
      haptic("success");
      setOpen(false);
      setPicked(null);
      setMsg({ tone: "ok", text: `Додано чернеток: ${res.created.length}. Відкрийте кожну — ціна, завдаток, кількість — і «Опублікувати».` });
      query.reload();
      onAdded();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: errorMessage(e as ApiError, t) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      {left.length > 0 && (
        <Card className="space-y-3 ring-1 ring-accent/40">
          <div className="flex items-center gap-3">
            <div className="flex shrink-0 -space-x-3">
              {left.slice(0, 3).map((i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={i.sku} src={i.thumb ?? undefined} alt="" className="h-12 w-9 rounded-xl border-2 border-section bg-white object-cover" />
              ))}
            </div>
            <div className="min-w-0">
              <p className="font-semibold">Ваші костюми з фото — ще {left.length} з {items.length}</p>
              <p className="text-sm text-hint">З фото, які ви надсилали. Додамо чернетками — ціни й екземпляри вкажете ви.</p>
            </div>
          </div>
          <Button block onClick={() => setOpen(true)}>Переглянути й додати</Button>
        </Card>
      )}
      <Sheet
        open={open}
        title="Ваші костюми"
        onClose={() => setOpen(false)}
        footer={
          <div className="space-y-2 pb-3">
            {!query.data.storage && <Notice tone="warn">Сховище фото ще не налаштовано — додати не вийде.</Notice>}
            <Button block loading={busy} disabled={skus.length === 0 || !query.data.storage} onClick={add}>
              Додати чернетками: {skus.length}
            </Button>
          </div>
        }
      >
        <p className="pb-3 text-sm text-hint">
          Назви й артикули — за фото, змінити можна будь-коли. Фото пройде обробку (фон і світло), ви схвалите його в костюмі.
          Клієнти побачать костюм лише після «Опублікувати».
        </p>
        <ul className="space-y-2">
          {items.map((i) => (
            <li key={i.sku}>
              <label className={cx("flex items-center gap-3 rounded-2xl bg-section p-2", i.exists && "opacity-60")}>
                <input
                  type="checkbox"
                  className="h-5 w-5 shrink-0 accent-[var(--brand)]"
                  checked={!i.exists && Boolean(chosen[i.sku])}
                  disabled={i.exists}
                  onChange={(e) => setPicked({ ...chosen, [i.sku]: e.target.checked })}
                />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={i.thumb ?? undefined} alt="" className="h-16 w-13 shrink-0 rounded-xl bg-white object-cover" />
                <span className="min-w-0">
                  <span className="block font-medium leading-snug">{i.name}</span>
                  <span className="block text-xs text-hint">{i.sku}{i.inflatable ? " · надувний" : ""}{i.photos > 1 ? ` · ${i.photos} фото` : ""}</span>
                  {i.exists && <span className="block text-xs text-ok">уже в каталозі</span>}
                  {!i.exists && i.similar && <span className="block text-xs text-warn">схоже, вже є: {i.similar}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </Sheet>
    </>
  );
}

type QuantityRow = { quantity: string; price: string };
/** Rows the owner actually filled in (a fully empty row is ignored). */
const filledRows = (rows: QuantityRow[]) => rows.filter((r) => r.quantity.trim() !== "" || r.price.trim() !== "");

const productSchema = z
  .object({
    nameUk: z.string().trim().min(2, "Вкажіть назву"),
    sku: z.string().trim().regex(/^[A-Za-z0-9-]{2,40}$/, "Латиниця, цифри, дефіс"),
    categoryId: z.string().optional(),
    isInflatable: z.boolean(),
    kind: z.enum(["COSTUME", "ACCESSORY"]),
    descriptionUk: z.string().optional(),
    careUk: z.string().optional(),
    color: z.string().optional(),
    /** Required except in a draft that has no price yet (D-071): such a draft can be saved without one. */
    pricesRequired: z.boolean(),
    dayPrice: z.string().regex(/^(\d+([.,]\d{1,2})?)?$/, "Ціна за добу, грн"),
    extraDayPrice: z.string().regex(/^(\d+([.,]\d{1,2})?)?$/, "Сума, грн").optional(),
    deposit: z.string().regex(/^(\d+([.,]\d{1,2})?)?$/, "Завдаток, грн"),
    /** Price to buy one piece (D-066); empty = rent only. */
    salePrice: z.string().regex(/^(\d+([.,]\d{1,2})?)?$/, "Сума, грн").refine((v) => !v || Number(v.replace(",", ".")) > 0, "Більше 0 або порожньо").optional(),
    minDays: z.string().regex(/^\d*$/).optional(),
    maxDays: z.string().regex(/^\d*$/).optional(),
    purchaseCost: z.string().regex(/^(\d+([.,]\d{1,2})?)?$/).optional(),
    isRecommended: z.boolean(),
    sizes: z.string().optional(),
    /** «Чим більше — тим вигідніше» (D-060): 2, 3, 4… of this costume; 1 piece = dayPrice. */
    quantityRows: z.array(z.object({ quantity: z.string(), price: z.string() })),
  })
  .superRefine((v, ctx) => {
    if (v.pricesRequired && !v.dayPrice.trim()) ctx.addIssue({ code: "custom", path: ["dayPrice"], message: "Ціна за добу, грн" });
    if (v.pricesRequired && !v.deposit.trim()) ctx.addIssue({ code: "custom", path: ["deposit"], message: "Завдаток, грн" });
    const rows = filledRows(v.quantityRows);
    const bad = rows.some((r) => {
      const q = Number(r.quantity.trim());
      return !/^\d+$/.test(r.quantity.trim()) || q < 2 || q > 100 || !/^\d+([.,]\d{1,2})?$/.test(r.price.trim()) || (toKopecks(r.price) ?? 0) < 1;
    });
    if (bad) ctx.addIssue({ code: "custom", path: ["quantityRows"], message: "Кількість — від 2 до 100, ціна — сума більше 0 грн" });
    else if (new Set(rows.map((r) => Number(r.quantity))).size !== rows.length) {
      ctx.addIssue({ code: "custom", path: ["quantityRows"], message: "Однакова кількість у двох рядках" });
    }
  });
type ProductForm = z.infer<typeof productSchema>;

type ProductFull = {
  id: string; sku: string; slug: string; status: string; kind: "COSTUME" | "ACCESSORY"; isInflatable: boolean; name: { uk?: string };
  description: { uk?: string } | null; careInstructions: { uk?: string } | null; color: string | null; categoryId: string | null;
  dayPrice: number | null; extraDayPrice: number | null; deposit: number | null; prepayment: number; salePrice: number | null; minDays: number | null; maxDays: number | null; purchaseCost: number | null; isRecommended: boolean;
  quantityPrices: Array<{ quantity: number; dayPrice: number }>;
  variants: Array<{ id: string; sizeLabel: string; heightMinCm: number | null; heightMaxCm: number | null; isActive: boolean }>;
  kitComponents: Array<{ name: { uk?: string }; isRequired: boolean; quantity: number }>;
  units: Array<{ id: string; inventoryNumber: string; state: string; techStatus: string; variant: { sizeLabel: string } }>;
  photos: Array<{
    id: string; isCover: boolean; isVisible: boolean; url: string | null; processedUrl: string | null; processingStatus: string; approvalStatus: string;
    processingError: string | null; heic: boolean;
  }>;
  photoProcessing: { available: boolean; reason: "disabled" | "no-model" | "low-memory" | null; memoryGb: number | null };
};

function toPayload(v: ProductForm) {
  return {
    sku: v.sku.trim().toUpperCase(),
    kind: v.kind,
    isInflatable: v.isInflatable,
    categoryId: v.categoryId || undefined,
    name: { uk: v.nameUk.trim() },
    description: v.descriptionUk?.trim() ? { uk: v.descriptionUk.trim() } : undefined,
    careInstructions: v.careUk?.trim() ? { uk: v.careUk.trim() } : undefined,
    color: v.color?.trim() || undefined,
    dayPrice: toKopecks(v.dayPrice),
    extraDayPrice: toKopecks(v.extraDayPrice),
    deposit: toKopecks(v.deposit),
    salePrice: toKopecks(v.salePrice) ?? null,
    quantityPrices: filledRows(v.quantityRows).map((r) => ({ quantity: Number(r.quantity), dayPrice: toKopecks(r.price)! })),
    minDays: v.minDays ? Number(v.minDays) : undefined,
    maxDays: v.maxDays ? Number(v.maxDays) : undefined,
    purchaseCost: toKopecks(v.purchaseCost),
    isRecommended: v.isRecommended,
  };
}

function ProductFields({ form, categories, creating }: { form: ReturnType<typeof useForm<ProductForm>>; categories: Array<{ id: string; name: unknown }>; creating: boolean }) {
  const { locale } = useApp();
  const e = form.formState.errors;
  const rows = useFieldArray({ control: form.control, name: "quantityRows" });
  const dayPrice = useWatch({ control: form.control, name: "dayPrice" });
  const addRow = () => {
    const taken = form.getValues("quantityRows").map((r) => Number(r.quantity)).filter((n) => Number.isInteger(n));
    rows.append({ quantity: String(Math.max(1, ...taken) + 1), price: "" }, { shouldFocus: false });
  };
  return (
    <Card className="space-y-3">
      <Field label="Назва" error={e.nameUk?.message}><TextInput {...form.register("nameUk")} placeholder="Надувний динозавр" /></Field>
      <Field label="Артикул (SKU)" info={HELP.sku} error={e.sku?.message}>
        <TextInput
          {...form.register("sku")}
          placeholder="INF-DINO-01"
          disabled={!creating}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          className="uppercase placeholder:normal-case"
        />
      </Field>
      {/* Short labels (the «за 1 шт.» details live behind the «i») in a slightly smaller size: one line per label on a phone. */}
      <div className="grid grid-cols-2 items-end gap-3 [&_label>span:first-child]:text-[13px]">
        <Field label="Ціна за добу, грн" info={HELP.dayPrice} error={e.dayPrice?.message}><TextInput inputMode="decimal" {...form.register("dayPrice")} /></Field>
        <Field label="Завдаток, грн" info={HELP.deposit} error={e.deposit?.message}><TextInput inputMode="decimal" {...form.register("deposit")} /></Field>
        <Field label="Ціна продажу, грн" info={HELP.salePrice} error={e.salePrice?.message}><TextInput inputMode="decimal" placeholder="тільки оренда" {...form.register("salePrice")} /></Field>
        <Field label="Наступні доби, грн" info={HELP.extraDayPrice} error={e.extraDayPrice?.message}><TextInput inputMode="decimal" placeholder="як перша" {...form.register("extraDayPrice")} /></Field>
        <Field label="Закупівля, грн" info={HELP.purchaseCost}><TextInput inputMode="decimal" {...form.register("purchaseCost")} /></Field>
        <Field label="Мін. діб" info={HELP.minDays}><TextInput inputMode="numeric" {...form.register("minDays")} /></Field>
        <Field label="Макс. діб" info={HELP.maxDays}><TextInput inputMode="numeric" {...form.register("maxDays")} /></Field>
      </div>
      <p className="px-1 text-xs text-hint">
        Суми — у гривнях, можна з копійками: «1436,50». Натисніть <span className="font-serif font-bold italic text-accent">i</span> біля поля — там пояснення.
      </p>
      <div className="space-y-2 pt-1">
        <p className="px-1 font-semibold">Чим більше — тим вигідніше</p>
        <p className="px-1 text-xs text-hint">
          Ціна за добу разом за кілька таких костюмів в одному бронюванні. 1 шт. — це «Ціна за добу» вище. Якщо
          костюмів більше, ніж у таблиці, — діє останній рядок, а кожен наступний костюм за звичайною ціною. Завдаток —
          за кожен костюм окремо. Порожня таблиця — без знижки.
        </p>
        <div className="grid grid-cols-[1fr_1.4fr_2.25rem] gap-2 px-1 text-sm font-medium text-hint">
          <span>Кількість, шт.</span>
          <span>Разом за добу, грн</span>
        </div>
        <div className="grid grid-cols-[1fr_1.4fr_2.25rem] items-center gap-2 text-[16px] text-hint">
          <span className="rounded-2xl border border-dashed border-line px-4 py-3">1</span>
          <span className="rounded-2xl border border-dashed border-line px-4 py-3 tabular-nums">{dayPrice?.trim() || "—"}</span>
        </div>
        {rows.fields.map((f, i) => (
          <div key={f.id} className="grid grid-cols-[1fr_1.4fr_2.25rem] items-center gap-2">
            <TextInput aria-label="Кількість, шт." inputMode="numeric" {...form.register(`quantityRows.${i}.quantity`)} />
            <TextInput aria-label="Ціна за добу разом, грн" inputMode="decimal" {...form.register(`quantityRows.${i}.price`)} />
            <button type="button" aria-label="Видалити рядок" className="h-11 text-danger" onClick={() => rows.remove(i)}>✕</button>
          </div>
        ))}
        {(e.quantityRows?.message || e.quantityRows?.root?.message) && (
          <p className="px-1 text-xs text-danger">{e.quantityRows?.message ?? e.quantityRows?.root?.message}</p>
        )}
        <Button type="button" variant="secondary" block onClick={addRow}>+ Додати рядок</Button>
      </div>
      {creating && (
        <Field label="Розміри через кому" info={HELP.sizes} error={e.sizes?.message}><TextInput {...form.register("sizes")} placeholder="S, M, L  або  Один розмір" /></Field>
      )}
      <Field label="Категорія">
        <select {...form.register("categoryId")} className="w-full rounded-2xl border border-line bg-bg px-4 py-3 text-[16px]">
          <option value="">— без категорії —</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{pick(c.name, locale)}</option>)}
        </select>
      </Field>
      <Field label="Тип">
        <select {...form.register("kind")} className="w-full rounded-2xl border border-line bg-bg px-4 py-3 text-[16px]">
          <option value="COSTUME">Костюм</option>
          <option value="ACCESSORY">Аксесуар</option>
        </select>
      </Field>
      <label className="flex items-center gap-3 px-1"><input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" {...form.register("isInflatable")} /> Надувний (з вентилятором)</label>
      <label className="flex items-center gap-3 px-1"><input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" {...form.register("isRecommended")} /> Показувати в рекомендаціях</label>
      <Field label="Колір"><TextInput {...form.register("color")} /></Field>
      <Field label="Опис"><TextArea rows={4} {...form.register("descriptionUk")} /></Field>
      <Field label="Догляд"><TextArea {...form.register("careUk")} /></Field>
    </Card>
  );
}

export function AdminNewProductScreen() {
  return (
    <AdminShell title="Новий костюм" back>
      <NewProductBody />
    </AdminShell>
  );
}

function NewProductBody() {
  const me = useMe();
  const { t } = useApp();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const categories = useFetch<{ categories: Array<{ id: string; name: unknown }> }>(me?.can.catalog ? "/api/admin/categories" : null);
  const form = useForm<ProductForm>({
    resolver: zodResolver(productSchema),
    defaultValues: { kind: "COSTUME", isInflatable: false, isRecommended: false, sizes: "Один розмір", quantityRows: [], pricesRequired: true, dayPrice: "", deposit: "" },
  });
  if (!me) return null;
  const submit = form.handleSubmit(async (v) => {
    setError(null);
    const sizes = (v.sizes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    try {
      const res = await api.post<{ product: { id: string } }>("/api/admin/products", {
        ...toPayload(v),
        slug: v.sku.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
        variants: (sizes.length ? sizes : ["Один розмір"]).map((sizeLabel, i) => ({ sizeLabel, sortOrder: i })),
      });
      haptic("success");
      router.replace(`/admin/catalog/${res.product.id}`);
    } catch (e) {
      setError(errorMessage(e as ApiError, t));
    }
  });
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <ProductFields form={form} categories={categories.data?.categories ?? []} creating />
      {error && <Notice tone="danger">{error}</Notice>}
      <Button type="submit" block loading={form.formState.isSubmitting}>Створити (як чернетку)</Button>
    </form>
  );
}

export function AdminProductScreen({ id }: { id: string }) {
  return (
    <AdminShell title="Костюм" back>
      <ProductBody id={id} />
    </AdminShell>
  );
}

function ProductBody({ id }: { id: string }) {
  const me = useMe();
  const query = useFetch<{ product: ProductFull }>(me?.can.catalog ? `/api/admin/products/${id}` : null);
  const categories = useFetch<{ categories: Array<{ id: string; name: unknown }> }>(me?.can.catalog ? "/api/admin/categories" : null);
  if (!me) return null;
  if (!me.can.catalog) return <EmptyState title="Немає доступу" text="Каталог доступний власнику." />;
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data || !categories.data) return <Skeleton className="h-64" />;
  return <ProductEditor key={query.data.product.id} product={query.data.product} categories={categories.data.categories} reload={query.reload} />;
}

function ProductEditor({ product: p, categories, reload }: { product: ProductFull; categories: Array<{ id: string; name: unknown }>; reload: () => void }) {
  const { t } = useApp();
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    try {
      await fn();
      haptic("success");
      setMsg({ tone: "ok", text: ok });
      reload();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: errorMessage(e as ApiError, t) });
    }
  };
  const form = useForm<ProductForm>({
    resolver: zodResolver(productSchema),
    defaultValues: {
      // Once a price is set it stays required (an empty field would not clear it on the server).
      pricesRequired: p.status === "PUBLISHED" || p.dayPrice !== null || p.deposit !== null,
      nameUk: p.name.uk ?? "", sku: p.sku, categoryId: p.categoryId ?? "", isInflatable: p.isInflatable, kind: p.kind,
      descriptionUk: p.description?.uk ?? "", careUk: p.careInstructions?.uk ?? "", color: p.color ?? "",
      dayPrice: uah(p.dayPrice), extraDayPrice: uah(p.extraDayPrice), deposit: uah(p.deposit),
      salePrice: p.salePrice ? uah(p.salePrice) : "",
      minDays: p.minDays ? String(p.minDays) : "", maxDays: p.maxDays ? String(p.maxDays) : "",
      purchaseCost: uah(p.purchaseCost), isRecommended: p.isRecommended,
      quantityRows: p.quantityPrices.map((r) => ({ quantity: String(r.quantity), price: uah(r.dayPrice) })),
    },
  });
  const save = form.handleSubmit((v) => {
    const { sku: _sku, ...patch } = toPayload(v);
    void _sku;
    return run(() => api.patch(`/api/admin/products/${p.id}`, { ...patch, categoryId: v.categoryId || null }), "Збережено");
  });
  const setStatus = (status: string) => run(() => api.patch(`/api/admin/products/${p.id}`, { status }), `Статус: ${STATUS_LABEL[status]}`);
  const liveUnits = p.units.filter((u) => u.state !== "RETIRED" && u.state !== "SOLD").length;
  const freeUnits = p.units.filter((u) => u.state === "AVAILABLE").length;
  const priced = p.dayPrice !== null && p.deposit !== null;
  const publish = async () => {
    if (!priced) {
      haptic("error");
      setMsg({ tone: "danger", text: "Спершу вкажіть ціну за добу й завдаток та натисніть «Зберегти»." });
      return;
    }
    if (liveUnits === 0 && !(await confirmDialog("Екземплярів ще немає: клієнти побачать костюм, але не зможуть його забронювати. Опублікувати все одно?"))) return;
    await setStatus("PUBLISHED");
  };

  return (
    <div className="space-y-5">
      <Card className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate font-semibold">{p.name.uk}</p>
            <p className="text-sm text-hint">{p.sku}</p>
            <p className="text-sm">
              📦 Загальна кількість: <b className="whitespace-nowrap">{liveUnits} шт.</b>
              {liveUnits > 0 && <span className="text-hint"> · вільно зараз {freeUnits}</span>}
            </p>
            <Badge tone={p.status === "PUBLISHED" ? "ok" : "neutral"}>{STATUS_LABEL[p.status]}</Badge>
          </div>
          {p.status !== "PUBLISHED" ? (
            <Button onClick={publish}>Опублікувати</Button>
          ) : (
            <Button variant="secondary" onClick={() => setStatus("DRAFT")}>Зняти з показу</Button>
          )}
        </div>
        <Readiness product={p} liveUnits={liveUnits} priced={priced} />
      </Card>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}

      <form id="product-form" onSubmit={save} className="scroll-mt-4 space-y-3" noValidate>
        <ProductFields form={form} categories={categories} creating={false} />
        <Button type="submit" block loading={form.formState.isSubmitting}>Зберегти</Button>
      </form>

      <SizesSection product={p} run={run} />
      <KitSection product={p} run={run} />
      <UnitsSection product={p} run={run} />
      <PhotosSection product={p} run={run} reload={reload} />

      {p.status !== "ARCHIVED" && (
        <Button variant="danger" block onClick={async () => (await confirmDialog("Перенести костюм в архів? Він зникне з каталогу.")) && setStatus("ARCHIVED")}>
          В архів
        </Button>
      )}
    </div>
  );
}

type Run = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

/**
 * What is still missing before customers can book the costume: steps in the order the owner does
 * them; a tap scrolls to the section. Units and photos are what new costumes most often lack.
 */
function Readiness({ product: p, liveUnits, priced }: { product: ProductFull; liveUnits: number; priced: boolean }) {
  const steps: Array<{ done: boolean; text: string; href?: string; hint?: string }> = [
    priced && p.dayPrice !== 0
      ? { done: true, text: "Назва, артикул, ціна й завдаток" }
      : { done: false, text: priced ? "Ціна за добу — зараз 0 ₴" : "Ціна за добу й завдаток", href: "#product-form", hint: "у формі нижче → «Зберегти»" },
    { done: p.variants.some((v) => v.isActive), text: "Розміри", href: "#sizes" },
    { done: liveUnits > 0, text: liveUnits > 0 ? `Кількість: ${liveUnits} шт.` : "Кількість (екземпляри)", href: "#units", hint: "без них не забронювати" },
    { done: p.photos.length > 0, text: p.photos.length > 0 ? `Фото: ${p.photos.length}` : "Фото", href: "#photos", hint: "клієнти бачать костюм на фото" },
    { done: p.status === "PUBLISHED", text: "Опубліковано", hint: "кнопка вгорі" },
  ];
  if (steps.every((s) => s.done)) return <Notice tone="ok">Усе готово: костюм у каталозі, клієнти можуть бронювати.</Notice>;
  return (
    <ol className="space-y-1 border-t border-line pt-3 text-[15px]">
      {steps.map((s) => {
        const body = (
          <>
            <span className={cx("flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold", s.done ? "bg-ok text-white" : "border border-line text-hint")}>
              {s.done ? "✓" : ""}
            </span>
            <span className={cx(s.done && "text-hint")}>{s.text}</span>
            {!s.done && s.hint && <span className="text-xs text-hint">— {s.hint}</span>}
          </>
        );
        return (
          <li key={s.text}>
            {s.href && !s.done ? (
              // Scroll without a #hash: a hash would add a history entry and break Telegram's «Назад».
              <button
                type="button"
                className="flex items-center gap-2 py-0.5 text-left text-accent"
                onClick={() => document.getElementById(s.href!.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" })}
              >
                {body}
              </button>
            ) : (
              <span className="flex items-center gap-2 py-0.5">{body}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function SizesSection({ product: p, run }: { product: ProductFull; run: Run }) {
  const [label, setLabel] = useState("");
  const [hMin, setHMin] = useState("");
  const [hMax, setHMax] = useState("");
  return (
    <Section id="sizes" title="Розміри">
      <Card className="space-y-3">
        {p.variants.map((v) => (
          <Row key={v.id} label={v.sizeLabel} value={v.heightMinCm || v.heightMaxCm ? `${v.heightMinCm ?? "…"}–${v.heightMaxCm ?? "…"} см` : ""} />
        ))}
        <div className="grid grid-cols-3 gap-2">
          <TextInput placeholder="Розмір" value={label} onChange={(e) => setLabel(e.target.value)} />
          <TextInput placeholder="Зріст від" inputMode="numeric" value={hMin} onChange={(e) => setHMin(e.target.value)} />
          <TextInput placeholder="до" inputMode="numeric" value={hMax} onChange={(e) => setHMax(e.target.value)} />
        </div>
        <Button
          variant="secondary"
          block
          disabled={!label.trim()}
          onClick={() =>
            run(async () => {
              await api.post(`/api/admin/products/${p.id}/variants`, {
                sizeLabel: label.trim(), heightMinCm: hMin ? Number(hMin) : undefined, heightMaxCm: hMax ? Number(hMax) : undefined, sortOrder: p.variants.length,
              });
              setLabel(""); setHMin(""); setHMax("");
            }, "Розмір додано")
          }
        >
          Додати розмір
        </Button>
      </Card>
    </Section>
  );
}

function KitSection({ product: p, run }: { product: ProductFull; run: Run }) {
  const [required, setRequired] = useState(p.kitComponents.filter((k) => k.isRequired).map((k) => k.name.uk).join("\n"));
  const [optional, setOptional] = useState(p.kitComponents.filter((k) => !k.isRequired).map((k) => k.name.uk).join("\n"));
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <Section id="kit" title="Комплектація">
      <Card className="space-y-3">
        <Field label="Входить (по одному на рядок)"><TextArea rows={4} value={required} onChange={(e) => setRequired(e.target.value)} placeholder={"Костюм\nВентилятор\nБатарейний блок"} /></Field>
        <Field label="За бажанням"><TextArea rows={2} value={optional} onChange={(e) => setOptional(e.target.value)} /></Field>
        <Button
          variant="secondary"
          block
          onClick={() =>
            run(() => api.put(`/api/admin/products/${p.id}/kit`, {
              items: [...lines(required).map((n) => ({ name: { uk: n }, isRequired: true })), ...lines(optional).map((n) => ({ name: { uk: n }, isRequired: false }))],
            }), "Комплектацію збережено")
          }
        >
          Зберегти комплектацію
        </Button>
      </Card>
    </Section>
  );
}

const UNIT_STATE: Record<string, string> = {
  AVAILABLE: "на складі", RESERVED: "відкладено", RENTED: "в оренді", AWAITING_INSPECTION: "огляд", CLEANING: "чистка", REPAIR: "ремонт", DAMAGED: "пошкоджено", RETIRED: "списано",
  SOLD: "продано",
};

function UnitsSection({ product: p, run }: { product: ProductFull; run: Run }) {
  const [variantId, setVariantId] = useState(p.variants[0]?.id ?? "");
  const [count, setCount] = useState("1");
  const [prefix, setPrefix] = useState(p.sku.replace(/[^A-Za-z]/g, "").slice(0, 6).toUpperCase() || "UNIT");
  const [techOk, setTechOk] = useState(false);
  const stock = p.units.filter((u) => u.state !== "RETIRED" && u.state !== "SOLD");
  const bySize = [...stock.reduce((m, u) => m.set(u.variant.sizeLabel, (m.get(u.variant.sizeLabel) ?? 0) + 1), new Map<string, number>())];
  return (
    <Section id="units" title={`Загальна кількість: ${stock.length} шт.`} action={<InfoTip title={HELP.units.title}>{HELP.units.text}</InfoTip>}>
      <Card className="space-y-3">
        {p.units.length === 0 && <p className="text-sm text-hint">Ще немає жодної штуки — без них костюм не можна забронювати. Додайте нижче.</p>}
        {stock.length > 0 && (
          <p className="text-sm text-hint">
            {bySize.length > 1 ? `За розмірами: ${bySize.map(([size, n]) => `${size} — ${n}`).join(", ")}. ` : ""}
            Кожна штука має свій номер — так видно, яка саме в оренді.
          </p>
        )}
        {p.units.map((u) => (
          <Row
            key={u.id}
            label={`${u.inventoryNumber} · ${u.variant.sizeLabel}`}
            value={<span className="text-sm">{UNIT_STATE[u.state]}{p.isInflatable ? ` · техстан ${u.techStatus === "OK" ? "✅" : "⚠️"}` : ""}</span>}
          />
        ))}
        <div className="grid grid-cols-3 gap-2">
          <select value={variantId} onChange={(e) => setVariantId(e.target.value)} className="rounded-2xl border border-line bg-bg px-3 py-3 text-[16px]">
            {p.variants.map((v) => <option key={v.id} value={v.id}>{v.sizeLabel}</option>)}
          </select>
          <TextInput inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} placeholder="К-сть" />
          <TextInput
            value={prefix}
            onChange={(e) => setPrefix(e.target.value.toUpperCase())}
            placeholder="Префікс"
            aria-label="Префікс номера"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        {p.isInflatable && (
          <label className="flex items-center gap-3 px-1 text-sm">
            <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={techOk} onChange={(e) => setTechOk(e.target.checked)} />
            Вентилятор і батарею перевірено — можна бронювати
          </label>
        )}
        <Button
          variant="secondary"
          block
          disabled={!variantId || !/^\d+$/.test(count) || !/^[A-Z]{2,10}$/.test(prefix)}
          onClick={() => run(() => api.post(`/api/admin/products/${p.id}/units`, { variantId, count: Number(count), prefix, techOk }), "Екземпляри додано")}
        >
          Додати екземпляри ({prefix}-001…)
        </Button>
      </Card>
    </Section>
  );
}

/** The processor's English error → a short explanation for the owner. */
function photoErrorText(error: string | null): string {
  const e = (error ?? "").toLowerCase();
  if (e.includes("memory")) return "серверу не вистачило пам'яті";
  if (e.includes("cannot read")) return "не вдалося прочитати файл";
  if (e.includes("too long")) return "обробка тривала надто довго";
  if (e.includes("missing")) return "файл не знайдено у сховищі";
  return "помилка обробки";
}

function PhotosSection({ product: p, run, reload }: { product: ProductFull; run: Run; reload: () => void }) {
  const [uploading, setUploading] = useState(false);
  // Photos the owner tapped to see the other version (до ⇄ після).
  const [flipped, setFlipped] = useState<Record<string, boolean>>({});
  const ai = p.photoProcessing;
  const inQueue = p.photos.some((ph) => ph.processingStatus === "PENDING" || ph.processingStatus === "PROCESSING");
  const toReview = p.photos.filter((ph) => ph.processingStatus === "DONE" && ph.approvalStatus === "PENDING").length;
  // While photos are in the queue, the card refreshes itself so the result appears without reopening.
  useEffect(() => {
    if (!inQueue) return;
    const timer = setInterval(reload, 5000);
    return () => clearInterval(timer);
  }, [inQueue, reload]);
  const post = (body: Record<string, unknown>, ok: string) => run(() => api.post(`/api/admin/products/${p.id}/photos`, body), ok);
  const order = (ids: string[]) => post({ action: "order", photoIds: ids }, "Порядок збережено");
  const move = (i: number, d: -1 | 1) => {
    const ids = p.photos.map((x) => x.id);
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    return order(ids);
  };
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    await run(async () => {
      for (const file of Array.from(files)) {
        const data = new FormData();
        data.set("file", file);
        await api.upload(`/api/admin/products/${p.id}/photos`, data);
      }
    }, ai.available ? "Фото завантажено — обробляємо" : "Фото завантажено");
    setUploading(false);
  };
  const link = "text-xs font-semibold text-accent";
  return (
    <Section id="photos" title={`Фото (${p.photos.length})`}>
      <Card className="space-y-3">
        {toReview > 0 && (
          <Notice tone="ok">
            Оброблено {toReview} фото (без фону, світло й різкість) — перевірте і схваліть. Доки не схвалите, клієнти бачать оригінал.
          </Notice>
        )}
        <div className="grid grid-cols-2 gap-3">
          {p.photos.map((ph, i) => {
            const done = ph.processingStatus === "DONE" && Boolean(ph.processedUrl);
            const busy = ph.processingStatus === "PENDING" || ph.processingStatus === "PROCESSING";
            // By default the version that matters now: without background when it waits for review or is approved.
            const preferAfter = done && ph.approvalStatus !== "REJECTED";
            const after = done && (flipped[ph.id] ? !preferAfter : preferAfter);
            return (
              <div key={ph.id} className="space-y-1.5">
                <button
                  type="button"
                  className="relative block w-full text-left"
                  disabled={!done}
                  onClick={() => setFlipped((f) => ({ ...f, [ph.id]: !f[ph.id] }))}
                  aria-label={done ? "Порівняти до і після" : undefined}
                >
                  <Photo url={after ? ph.processedUrl : ph.url} alt="" className={cx("aspect-[3/4] w-full rounded-2xl", after && "checker", !ph.isVisible && "opacity-45")} />
                  {ph.isCover && <span className="absolute left-1 top-1 rounded-full bg-accent px-2 py-0.5 text-[10px] font-bold text-white">обкладинка</span>}
                  {!ph.isVisible && <span className="absolute left-1 top-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-bold text-white">🙈 клієнти не бачать</span>}
                  {done && (
                    <span className="absolute bottom-1 right-1 rounded-full bg-black/60 px-2 py-0.5 text-[11px] font-semibold text-white">
                      {after ? "після" : "до"} ⇄
                    </span>
                  )}
                  {busy && (
                    <span className="absolute inset-x-1 bottom-1 rounded-xl bg-black/60 px-2 py-1 text-center text-[11px] font-semibold text-white">
                      ⏳ Обробляємо…
                    </span>
                  )}
                </button>
                <div className="flex justify-between text-sm">
                  <button type="button" className="px-2 text-accent disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)}>◀</button>
                  {!ph.isCover && (
                    <button type="button" className="text-xs text-accent" onClick={() => post({ action: "cover", photoId: ph.id }, "Обкладинку змінено")}>
                      обкладинка
                    </button>
                  )}
                  {!ph.isCover && (
                    <button
                      type="button"
                      className="text-xs text-accent"
                      onClick={() => post({ action: "visible", photoId: ph.id, visible: !ph.isVisible }, ph.isVisible ? "Фото сховано від клієнтів" : "Клієнти бачать це фото")}
                    >
                      {ph.isVisible ? "сховати" : "показати"}
                    </button>
                  )}
                  <button type="button" className="px-2 text-accent disabled:opacity-30" disabled={i === p.photos.length - 1} onClick={() => move(i, 1)}>▶</button>
                </div>
                {done && ph.approvalStatus === "PENDING" && (
                  <div className="grid gap-1.5">
                    <Button className="min-h-9 px-2 text-sm" onClick={() => post({ action: "review", photoId: ph.id, decision: "APPROVED" }, "Клієнти бачать оброблене фото")}>
                      ✅ Схвалити
                    </Button>
                    <Button variant="secondary" className="min-h-9 px-2 text-xs" onClick={() => post({ action: "review", photoId: ph.id, decision: "REJECTED" }, "Клієнти бачать оригінал")}>
                      Залишити оригінал
                    </Button>
                  </div>
                )}
                {done && ph.approvalStatus === "APPROVED" && (
                  <p className="text-xs text-hint">
                    ✅ Оброблене ·{" "}
                    <button type="button" className={link} onClick={() => post({ action: "review", photoId: ph.id, decision: "REJECTED" }, "Клієнти бачать оригінал")}>
                      показувати оригінал
                    </button>
                  </p>
                )}
                {done && ph.approvalStatus === "REJECTED" && (
                  <p className="text-xs text-hint">
                    Оригінал ·{" "}
                    <button type="button" className={link} onClick={() => post({ action: "review", photoId: ph.id, decision: "APPROVED" }, "Клієнти бачать оброблене фото")}>
                      показувати оброблене
                    </button>
                  </p>
                )}
                {ph.processingStatus === "FAILED" && (
                  <p className="text-xs text-danger">
                    ⚠️ Не вдалося: {photoErrorText(ph.processingError)}
                    {ai.available && !ph.heic && (
                      <>
                        {" · "}
                        <button type="button" className={link} onClick={() => post({ action: "process", photoId: ph.id }, "Пробуємо ще раз")}>
                          ще раз
                        </button>
                      </>
                    )}
                  </p>
                )}
                {ph.processingStatus === "NOT_REQUESTED" && ai.available && !ph.heic && (
                  <button type="button" className={link} onClick={() => post({ action: "process", photoId: ph.id }, "Обробляємо")}>
                    ✨ Обробити фото
                  </button>
                )}
                {ph.processingStatus === "NOT_REQUESTED" && ai.available && ph.heic && <p className="text-xs text-hint">HEIC: обробка недоступна</p>}
              </div>
            );
          })}
        </div>
        <label className={cx("flex min-h-11 cursor-pointer items-center justify-center rounded-2xl bg-accent-soft font-semibold text-accent", uploading && "opacity-50")}>
          {uploading ? "Завантажуємо…" : "📷 Додати фото"}
          <input type="file" accept="image/jpeg,image/png,image/webp,image/heic" multiple hidden disabled={uploading} onChange={(e) => upload(e.target.files)} />
        </label>
        <p className="text-xs text-hint">
          {ai.available
            ? "Після завантаження фото обробляється автоматично (≈ 15–30 с): прибирається фон, покращуються світло й різкість; кольори костюма не змінюються. Оригінал зберігається завжди; клієнти бачать оброблене фото лише після «Схвалити». Торкніться фото, щоб порівняти до і після."
            : ai.reason === "low-memory"
              ? `Обробка фото вимкнена: серверу потрібно щонайменше 8 ГБ пам'яті${ai.memoryGb ? ` (зараз ${ai.memoryGb} ГБ)` : ""}. Оригінали зберігаються як є.`
              : ai.reason === "disabled"
                ? "Обробка фото вимкнена в налаштуваннях сервера. Оригінали зберігаються як є."
                : "Обробка фото: очікує налаштування на сервері. Оригінали зберігаються як є."}
        </p>
      </Card>
    </Section>
  );
}
