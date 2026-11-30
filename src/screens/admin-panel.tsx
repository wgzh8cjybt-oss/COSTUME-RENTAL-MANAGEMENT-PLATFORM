"use client";

import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { dobyUk, formatDateTime, formatMoney } from "@/client/format";
import { useFetch } from "@/client/use-fetch";
import { confirmDialog, haptic } from "@/client/telegram";
import { hoursList, notificationLabel } from "@/i18n/notification-labels";
import { Badge, Button, Card, Chip, EmptyState, ErrorState, Field, Notice, Row, Section, Skeleton, TextArea, TextInput, cx } from "@/ui/kit";

/** Panel building blocks: login, roles, order actions, team, business settings (D-057). */

export type Me = {
  staff: { name: string; role: string; login: string | null; permissions: string[] };
  ownerBootstrap: boolean;
  can: { bookings: boolean; catalog: boolean; finance: boolean; settings: boolean; staff: boolean; customers: boolean; broadcasts: boolean };
};

export function roleLabel(role: string, permissions: string[] = []): string {
  if (role === "OWNER") return "Власник";
  return permissions.includes("finance") ? "Працівник · фінанси" : "Працівник";
}

function apiError(e: unknown): string {
  const err = e as ApiError;
  const reason = (err.details as { reason?: string } | null)?.reason;
  switch (err.code) {
    case "UNAUTHENTICATED":
      return reason === "locked" ? "⛔ Забагато невдалих спроб. Спробуйте через 15 хвилин." : "Невірний логін або пароль.";
    case "RATE_LIMITED": return "Забагато спроб. Зачекайте кілька хвилин.";
    case "FORBIDDEN": return "⛔ Недостатньо прав.";
    case "UNIT_NOT_READY": return "Екземпляр ще не готовий до видачі — переназначте його в адмін-боті.";
    case "WAYBILL_REQUIRED": return "Спочатку додайте ТТН.";
    case "AMOUNT_EXCEEDS_BALANCE": return "Сума більша за доступний залишок.";
    case "INVALID_TRANSITION": return "Цей крок зараз недоступний.";
    case "VALIDATION": return "Перевірте введені дані.";
    case "CONFLICT": return "Конфлікт: дані змінилися, оновіть сторінку.";
    case "NETWORK": return "Немає зʼєднання.";
    default: return err.message || "Помилка.";
  }
}

// ───────────────────────────── Login ─────────────────────────────

export function LoginForm({ onDone }: { onDone: () => void }) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/admin/login", { login, password });
      haptic("success");
      onDone();
    } catch (err) {
      haptic("error");
      setError(apiError(err));
    } finally {
      setPassword("");
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <Card className="space-y-3">
        <p className="text-lg font-semibold">🔐 Вхід для команди</p>
        <p className="text-sm text-hint">Логін і пароль видає власник у розділі «Команда».</p>
        <Field label="Логін"><TextInput autoCapitalize="none" autoComplete="username" value={login} onChange={(e) => setLogin(e.target.value)} /></Field>
        <Field label="Пароль"><TextInput type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {error && <Notice tone="danger">{error}</Notice>}
        <Button type="submit" block loading={busy} disabled={!login || !password}>Увійти</Button>
      </Card>
    </form>
  );
}

// ───────────────────────────── Order actions ─────────────────────────────

const STATUS_ACTION: Record<string, string> = {
  AWAITING_PAYMENT: "💳 Чекаємо оплату",
  RESERVED: "↩️ Знову «Підтверджено»",
  PREPARING: "🛠 Готуємо",
  READY_TO_SHIP: "✅ Готово до видачі",
  SHIPPED_TO_CUSTOMER: "🚚 Відправлено",
  DELIVERED_TO_CUSTOMER: "📬 Доставлено",
  RENTAL_ACTIVE: "🤝 Видано / оренда триває",
  RETURN_EXPECTED: "⏳ Очікуємо повернення",
  RETURN_SHIPPED: "📮 Повернення відправлено",
  RETURNED: "↩️ Повернено",
};

export type PanelBooking = {
  booking: {
    id: string; number: string; kind: "RENTAL" | "SALE"; status: string; deliveryMethod: string; rentAmount: number; depositAmount: number;
    prepaymentAmount: number; saleAmount: number; billableDays: number;
  };
  balances: { charged: number; netPaid: number; depositHeld: number; depositReceived: number } | null;
  actions: {
    transitions: string[];
    canCancel: boolean;
    money: boolean;
    finance: boolean;
    /** Change the rent / deposit of the order by hand (D-061). */
    prices: boolean;
    manualPrices: { rentPerDay?: number; depositAmount?: number; reason: string; at: string } | null;
    waybill: boolean;
    pickupAddress: boolean;
    inspect: Array<{ unitId: string; inventoryNumber: string; inflatable: boolean }>;
    suggested: { prepayment: number; payment: number; deposit: number; depositHeld: number };
  };
  reminders: { hours: number[]; deadline: string; active: boolean };
  notifications: Array<{ templateKey: string; status: string; createdAt: string; sentAt: string | null }>;
  result?: { note?: string };
};

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now()));
const kop = (v: string) => Math.round(Number(v.replace(",", ".").replace(/\s/g, "")) * 100);

/** Button text for a status; a purchase is completed by handing it over / delivering it (D-066). */
function statusAction(s: string, b: PanelBooking["booking"]): string {
  if (s === "COMPLETED") return b.deliveryMethod === "PICKUP" ? "🤝 Видано покупцю" : "📬 Доставлено покупцю";
  return STATUS_ACTION[s] ?? s;
}

export function OrderActions({ data, onChange }: { data: PanelBooking; onChange: (d: PanelBooking) => void }) {
  const { actions: a, booking: b } = data;
  const sale = b.kind === "SALE";
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const fresh = await api.post<PanelBooking>(`/api/admin/bookings/${b.id}`, body);
      haptic("success");
      const note = fresh.result?.note;
      const penalty = note?.startsWith("penalty:") ? ` Нараховано штраф ${formatMoney(Number(note.split(":")[1]))}.` : "";
      setMsg({ tone: "ok", text: `${ok}${penalty}${note === "completed" ? " Бронювання закрито." : ""}` });
      onChange(fresh);
      return true;
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: apiError(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      {a.transitions.length > 0 && (
        <Section title="Наступний крок">
          <div className="grid gap-2">
            {a.transitions.map((s) => (
              <Button key={s} variant="secondary" block disabled={busy} onClick={() => act({ type: "status", to: s }, "Статус оновлено.")}>
                {statusAction(s, b)}
              </Button>
            ))}
          </div>
        </Section>
      )}
      {a.inspect.map((u) => <InspectForm key={u.unitId} unit={u} busy={busy} onSubmit={(body) => act({ type: "inspect", unitId: u.unitId, ...body }, `Огляд ${u.inventoryNumber} збережено.`)} />)}
      {a.money && <MoneyForm data={data} busy={busy} onSubmit={act} />}
      {a.prices && sale && <SalePriceForm key={b.saleAmount} data={data} busy={busy} onSubmit={act} />}
      {a.prices && !sale && <PricesForm key={`${b.rentAmount}:${b.depositAmount}:${b.prepaymentAmount}`} data={data} busy={busy} onSubmit={act} />}
      {a.waybill && <WaybillForm busy={busy} onSubmit={(direction, number) => act({ type: "waybill", direction, number }, "ТТН збережено.")} />}
      {a.pickupAddress && <TextAction title="Адреса видачі" placeholder="Нова адреса самовивозу" button="Змінити адресу (клієнт отримає сповіщення)" busy={busy} onSubmit={(address) => act({ type: "pickupAddress", address }, "Адресу оновлено.")} />}
      <RemindersBlock data={data} />
      {a.canCancel && (
        <CancelBlock
          sale={sale}
          busy={busy}
          onCancel={(reason) => act({ type: "cancel", reason }, `${sale ? "Замовлення" : "Бронювання"} скасовано, клієнт отримає сповіщення.`)}
        />
      )}
    </div>
  );
}

/** Kopecks → the text the owner types: "1400" or "1436,50". */
const uahText = (kopecks: number) => (kopecks % 100 === 0 ? String(kopecks / 100) : (kopecks / 100).toFixed(2).replace(".", ","));
const isUah = (v: string) => /^\d+([.,]\d{1,2})?$/.test(v.replace(/\s/g, ""));

/**
 * The owner changes the prices of this order (D-061): price per day for the whole order and the rent
 * are linked (one recalculates the other), the deposit for the whole order, a required reason.
 */
/** A purchase has one price (D-066): the owner may change it with a reason (e.g. a discount). */
function SalePriceForm({ data, busy, onSubmit }: { data: PanelBooking; busy: boolean; onSubmit: (b: Record<string, unknown>, ok: string) => Promise<boolean> }) {
  const b = data.booking;
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState(uahText(b.saleAmount));
  const [reason, setReason] = useState("");
  const valid = isUah(price) && reason.trim().length >= 3;
  const changed = valid && kop(price) !== b.saleAmount;
  const submit = async () => {
    if (!(await confirmDialog(`Змінити ціну покупки ${b.number} на ${price} ₴? Клієнт отримає сповіщення.`))) return;
    await onSubmit({ type: "prices", saleAmount: kop(price), reason: reason.trim() }, "Ціну покупки змінено, клієнт отримає сповіщення.");
  };
  return (
    <Section title="Ціна покупки">
      <Card className="space-y-3">
        {data.actions.manualPrices && <p className="text-sm text-hint">✏️ Змінено вручну: {data.actions.manualPrices.reason}</p>}
        {!open ? (
          <Button variant="secondary" block disabled={busy} onClick={() => setOpen(true)}>✏️ Змінити ціну покупки</Button>
        ) : (
          <>
            <Field label="Ціна покупки разом, грн"><TextInput inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></Field>
            <Field label="Причина (бачить лише команда)"><TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. знижка постійному клієнту" /></Field>
            {!isUah(price) && <p className="px-1 text-xs text-danger">Сума — число, до копійок: «1436,50».</p>}
            <Button block disabled={!changed || busy} onClick={submit}>Зберегти ціну</Button>
            <Button variant="ghost" block disabled={busy} onClick={() => setOpen(false)}>Скасувати</Button>
            <p className="text-xs text-hint">Різниця записується в облік як коригування.</p>
          </>
        )}
      </Card>
    </Section>
  );
}

function PricesForm({ data, busy, onSubmit }: { data: PanelBooking; busy: boolean; onSubmit: (b: Record<string, unknown>, ok: string) => Promise<boolean> }) {
  const b = data.booking;
  const days = b.billableDays;
  const manual = data.actions.manualPrices;
  const [open, setOpen] = useState(false);
  const [perDay, setPerDay] = useState(uahText(Math.round(b.rentAmount / days)));
  const [rent, setRent] = useState(uahText(b.rentAmount));
  const [deposit, setDeposit] = useState(uahText(b.depositAmount));
  const [prepayment, setPrepayment] = useState(uahText(b.prepaymentAmount));
  const [reason, setReason] = useState("");
  const onPerDay = (v: string) => {
    setPerDay(v);
    if (isUah(v)) setRent(uahText(kop(v) * days));
  };
  const onRent = (v: string) => {
    setRent(v);
    if (isUah(v)) setPerDay(uahText(Math.round(kop(v) / days)));
  };
  const valid = isUah(rent) && isUah(deposit) && isUah(prepayment) && reason.trim().length >= 3;
  const changed = valid && (kop(rent) !== b.rentAmount || kop(deposit) !== b.depositAmount || kop(prepayment) !== b.prepaymentAmount);
  const submit = async () => {
    if (!(await confirmDialog(`Змінити ціни замовлення ${b.number}? Оренда ${rent} ₴, застава ${deposit} ₴, завдаток ${prepayment} ₴. Клієнт отримає сповіщення.`))) return;
    await onSubmit(
      {
        type: "prices",
        ...(kop(rent) !== b.rentAmount ? { rentAmount: kop(rent) } : {}),
        ...(kop(deposit) !== b.depositAmount ? { depositAmount: kop(deposit) } : {}),
        ...(kop(prepayment) !== b.prepaymentAmount ? { prepaymentAmount: kop(prepayment) } : {}),
        reason: reason.trim(),
      },
      "Ціни замовлення змінено, клієнт отримає сповіщення.",
    );
  };
  return (
    <Section title="Ціни замовлення">
      <Card className="space-y-3">
        {manual && <p className="text-sm text-hint">✏️ Змінено вручну: {manual.reason}</p>}
        {!open ? (
          <Button variant="secondary" block disabled={busy} onClick={() => setOpen(true)}>✏️ Змінити ціну за добу, оренду, заставу або завдаток</Button>
        ) : (
          <>
            <Field label="Ціна за добу (за все замовлення), грн"><TextInput inputMode="decimal" value={perDay} onChange={(e) => onPerDay(e.target.value)} /></Field>
            <Field label={`Оренда разом за ${days} ${dobyUk(days, true)}, грн`}><TextInput inputMode="decimal" value={rent} onChange={(e) => onRent(e.target.value)} /></Field>
            <Field label="Застава разом, грн"><TextInput inputMode="decimal" value={deposit} onChange={(e) => setDeposit(e.target.value)} /></Field>
            <Field label="Завдаток разом, грн"><TextInput inputMode="decimal" value={prepayment} onChange={(e) => setPrepayment(e.target.value)} /></Field>
            <Field label="Причина (бачить лише команда)"><TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. знижка постійному клієнту" /></Field>
            {!valid && (rent !== "" || deposit !== "") && reason.trim().length >= 3 && (
              <p className="px-1 text-xs text-danger">Суми — числа, до копійок: «1436,50».</p>
            )}
            <Button block disabled={!changed || busy} onClick={submit}>Зберегти нові ціни</Button>
            <Button variant="ghost" block disabled={busy} onClick={() => setOpen(false)}>Скасувати</Button>
            <p className="text-xs text-hint">
              Різниця в оренді записується в облік як коригування. Застава розподіляється між костюмами. Якщо потім
              перенести дати — збережеться ця ціна за добу; якщо змінити склад — ціни порахуються заново з каталогу.
            </p>
          </>
        )}
      </Card>
    </Section>
  );
}

function MoneyForm({ data, busy, onSubmit }: { data: PanelBooking; busy: boolean; onSubmit: (b: Record<string, unknown>, ok: string) => Promise<boolean> }) {
  const { suggested, finance } = data.actions;
  const sale = data.booking.kind === "SALE";
  const kinds = sale
    // A purchase: only its payment (no deposit, no prepayment, D-066).
    ? [{ type: "payment", label: "Оплата покупки", suggested: suggested.payment }]
    : [
    ...(suggested.prepayment > 0 ? [{ type: "prepayment", label: "Завдаток отримано", suggested: suggested.prepayment }] : []),
    { type: "payment", label: "Оплата оренди", suggested: suggested.payment },
    { type: "deposit", label: "Застава отримана", suggested: suggested.deposit },
    ...(finance && suggested.depositHeld > 0
      ? [{ type: "depositRefund", label: "Повернути заставу", suggested: suggested.depositHeld }, { type: "depositWithhold", label: "Утримати із застави", suggested: suggested.depositHeld }]
      : []),
  ];
  const [type, setType] = useState(kinds[0]!.type);
  const current = kinds.find((k) => k.type === type) ?? kinds[0]!;
  const [amount, setAmount] = useState(current.suggested ? String(current.suggested / 100) : "");
  const [method, setMethod] = useState("CASH");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(newKey);
  const choose = (t: string) => {
    setType(t);
    const k = kinds.find((x) => x.type === t);
    setAmount(k?.suggested ? String(k.suggested / 100) : "");
  };
  const valid = kop(amount) > 0 && (type !== "depositWithhold" || reason.trim().length >= 3);
  const submit = async () => {
    if (type === "depositWithhold" && !(await confirmDialog(`Утримати ${amount} ₴ із застави?`))) return;
    const ok = await onSubmit(
      { type, amount: kop(amount), idempotencyKey: key, ...(type === "depositWithhold" ? { reason } : { method }) },
      `${current.label}: ${amount} ₴ — зафіксовано.`,
    );
    if (ok) {
      setKey(newKey());
      setReason("");
    }
  };
  return (
    <Section title="Гроші">
      <Card className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {kinds.map((k) => <Chip key={k.type} active={k.type === type} onClick={() => choose(k.type)}>{k.label}</Chip>)}
        </div>
        <Field label="Сума, грн"><TextInput inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        {type === "depositWithhold" ? (
          <Field label="Причина утримання"><TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. пошкоджено блискавку" /></Field>
        ) : (
          <div className="flex gap-2">
            {[["CASH", "Готівка"], ["CARD_TRANSFER", "Переказ на карту"], ["OTHER", "Інше"]].map(([v, l]) => (
              <Chip key={v} active={method === v} onClick={() => setMethod(v!)}>{l}</Chip>
            ))}
          </div>
        )}
        <Button block disabled={!valid || busy} onClick={submit}>Зафіксувати</Button>
        <p className="text-xs text-hint">
          {type === "prepayment"
            ? "Завдаток зараховується в оплату: спочатку оренда, решта — у заставу. "
            : ""}
          Застава — не дохід: обліковується окремо. Повторне натискання не створить дубль.
        </p>
      </Card>
    </Section>
  );
}

function WaybillForm({ busy, onSubmit }: { busy: boolean; onSubmit: (direction: string, number: string) => Promise<boolean> }) {
  const [direction, setDirection] = useState("OUTBOUND");
  const [number, setNumber] = useState("");
  return (
    <Section title="ТТН Нової Пошти">
      <Card className="space-y-3">
        <div className="flex gap-2">
          <Chip active={direction === "OUTBOUND"} onClick={() => setDirection("OUTBOUND")}>До клієнта</Chip>
          <Chip active={direction === "RETURN"} onClick={() => setDirection("RETURN")}>Повернення</Chip>
        </div>
        <TextInput inputMode="numeric" placeholder="20450000000000" value={number} onChange={(e) => setNumber(e.target.value)} />
        <Button variant="secondary" block disabled={busy || number.replace(/\D/g, "").length < 10} onClick={async () => (await onSubmit(direction, number)) && setNumber("")}>Зберегти ТТН</Button>
      </Card>
    </Section>
  );
}

function TextAction({ title, placeholder, button, busy, onSubmit }: { title: string; placeholder: string; button: string; busy: boolean; onSubmit: (v: string) => Promise<boolean> }) {
  const [value, setValue] = useState("");
  return (
    <Section title={title}>
      <Card className="space-y-3">
        <TextInput placeholder={placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
        <Button variant="secondary" block disabled={busy || value.trim().length < 3} onClick={async () => (await onSubmit(value.trim())) && setValue("")}>{button}</Button>
      </Card>
    </Section>
  );
}

function InspectForm({ unit, busy, onSubmit }: { unit: { inventoryNumber: string; inflatable: boolean }; busy: boolean; onSubmit: (b: Record<string, unknown>) => Promise<boolean> }) {
  const [complete, setComplete] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [damaged, setDamaged] = useState(false);
  const [damage, setDamage] = useState("");
  const [blower, setBlower] = useState(true);
  const [battery, setBattery] = useState(true);
  const [readyAt, setReadyAt] = useState("");
  const clean = complete && !dirty && !damaged && (!unit.inflatable || (blower && battery));
  const [outcome, setOutcome] = useState<string>("READY");
  const effective = !clean && outcome === "READY" ? (damaged ? "REPAIR" : "CLEANING") : outcome;
  const toggle = (label: string, value: boolean, set: (v: boolean) => void) => (
    <label className="flex items-center justify-between py-1.5 text-[15px]">
      {label}
      <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={value} onChange={(e) => set(e.target.checked)} />
    </label>
  );
  return (
    <Section title={`Огляд після повернення · ${unit.inventoryNumber}`}>
      <Card className="space-y-2">
        {toggle("Комплектність повна", complete, setComplete)}
        {toggle("Є забруднення", dirty, setDirty)}
        {toggle("Є пошкодження", damaged, setDamaged)}
        {damaged && <TextArea placeholder="Опишіть пошкодження" value={damage} onChange={(e) => setDamage(e.target.value)} />}
        {unit.inflatable && toggle("Вентилятор працює", blower, setBlower)}
        {unit.inflatable && toggle("Батарейний блок працює", battery, setBattery)}
        <div className="flex flex-wrap gap-2 pt-1">
          {[["READY", "Готовий"], ["CLEANING", "Чистка"], ["REPAIR", "Ремонт"], ["DAMAGED", "Пошкоджено"], ["RETIRED", "Списати"]].map(([v, l]) => (
            <Chip key={v} active={effective === v} disabled={v === "READY" && !clean} onClick={() => setOutcome(v!)}>{l}</Chip>
          ))}
        </div>
        {(effective === "CLEANING" || effective === "REPAIR") && (
          <Field label="Буде готовий (необовʼязково)"><TextInput type="datetime-local" value={readyAt} onChange={(e) => setReadyAt(e.target.value)} /></Field>
        )}
        <Button
          block
          disabled={busy || (damaged && damage.trim().length < 3)}
          onClick={async () => {
            if (effective === "RETIRED" && !(await confirmDialog(`Списати ${unit.inventoryNumber}? Він більше не буде доступний.`))) return;
            await onSubmit({
              completenessOk: complete, isDirty: dirty, isDamaged: damaged, damageDescription: damage || undefined,
              ...(unit.inflatable ? { blowerOk: blower, batteryOk: battery } : {}),
              outcome: effective, ...(readyAt ? { expectedReadyAt: new Date(readyAt).toISOString() } : {}),
            });
          }}
        >
          Зберегти огляд
        </Button>
      </Card>
    </Section>
  );
}

function RemindersBlock({ data }: { data: PanelBooking }) {
  const { reminders: r, notifications } = data;
  const STATUS: Record<string, string> = { SENT: "✓ надіслано", PENDING: "⏳ у черзі", SENDING: "⏳ надсилається", FAILED: "✗ не доставлено", CANCELLED: "— скасовано" };
  return (
    <Section title="Нагадування та повідомлення клієнту">
      <Card className="space-y-2">
        <p className="text-[15px]">
          {r.hours.length === 0
            ? "Нагадування про повернення вимкнені (Налаштування → Нагадування)."
            : `Нагадаємо в Telegram за ${hoursList(r.hours, "uk")} до повернення (${formatDateTime(r.deadline)}).`}
        </p>
        {notifications.length === 0 ? (
          <p className="text-sm text-hint">Повідомлень ще не було.</p>
        ) : (
          notifications.map((n, i) => (
            <Row key={i} label={notificationLabel(n.templateKey, "uk")} value={<span className="text-xs text-hint">{STATUS[n.status] ?? n.status} · {formatDateTime(n.sentAt ?? n.createdAt)}</span>} />
          ))
        )}
      </Card>
    </Section>
  );
}

function CancelBlock({ busy, onCancel, sale }: { busy: boolean; onCancel: (reason: string) => Promise<boolean>; sale?: boolean }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) return <Button variant="danger" block onClick={() => setOpen(true)}>{sale ? "❌ Скасувати замовлення" : "❌ Скасувати бронювання"}</Button>;
  return (
    <Card className="space-y-3">
      <p className="font-semibold text-danger">{sale ? "Скасування замовлення" : "Скасування бронювання"}</p>
      <TextInput placeholder="Причина (видно в історії)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="grid grid-cols-2 gap-2">
        <Button variant="secondary" onClick={() => setOpen(false)}>Ні</Button>
        <Button
          variant="danger"
          disabled={busy}
          onClick={async () => {
            if (!(await confirmDialog("Точно скасувати? Екземпляри звільняться, клієнт отримає сповіщення."))) return;
            if (await onCancel(reason.trim() || "Скасовано менеджером")) setOpen(false);
          }}
        >
          Так, скасувати
        </Button>
      </div>
    </Card>
  );
}

// ───────────────────────────── Team ─────────────────────────────

type StaffRow = { id: string; name: string; role: string; permissions: string[]; login: string | null; isActive: boolean; linked: boolean; lastLoginAt: string | null; isSelf: boolean };

function Credentials({ login, password, onClose }: { login: string; password: string; onClose: () => void }) {
  const copy = (v: string) => navigator.clipboard?.writeText(v).then(() => haptic("light"));
  return (
    <Card className="space-y-2 ring-2 ring-accent">
      <p className="font-semibold">🔑 Дані для входу (показуються один раз)</p>
      <Row label="Логін" value={<button type="button" className="font-mono text-accent" onClick={() => copy(login)}>{login} ⧉</button>} />
      <Row label="Пароль" value={<button type="button" className="font-mono text-accent" onClick={() => copy(password)}>{password} ⧉</button>} />
      <p className="text-xs text-hint">Передайте особисто. Працівник відкриває адмін-бота → «Панель» (або пише /start) → вводить логін і пароль.</p>
      <Button variant="secondary" block onClick={onClose}>Готово, передав</Button>
    </Card>
  );
}

export function TeamBody() {
  const query = useFetch<{ staff: StaffRow[] }>("/api/admin/staff");
  const [name, setName] = useState("");
  const [role, setRole] = useState("STAFF");
  const [creds, setCreds] = useState<{ login: string; password: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ login: string; password: string }>("/api/admin/staff", {
        name: name.trim(), role: role === "OWNER" ? "OWNER" : "STAFF", permissions: role === "FIN" ? ["finance"] : [],
      });
      setCreds(res);
      setName("");
      query.reload();
    } catch (e) {
      setError(apiError(e));
    } finally {
      setBusy(false);
    }
  };
  const staffAction = async (s: StaffRow, action: "reset" | "deactivate") => {
    const q = action === "reset" ? `Видати ${s.name} новий пароль? Старий перестане діяти.` : `Вимкнути доступ для ${s.name}?`;
    if (!(await confirmDialog(q))) return;
    try {
      const res = await api.post<{ login?: string; password?: string }>(`/api/admin/staff/${s.id}`, { action });
      if (res.login && res.password) setCreds({ login: res.login, password: res.password });
      query.reload();
    } catch (e) {
      setError(apiError(e));
    }
  };
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data) return <Skeleton className="h-40" />;
  return (
    <div className="space-y-4">
      {creds && <Credentials {...creds} onClose={() => setCreds(null)} />}
      {error && <Notice tone="danger">{error}</Notice>}
      <ul className="space-y-3">
        {query.data.staff.map((s) => (
          <li key={s.id}>
            <Card className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold">{s.name}{s.isSelf ? " (ви)" : ""}</p>
                <Badge tone={s.role === "OWNER" ? "accent" : "neutral"}>{roleLabel(s.role, s.permissions)}</Badge>
              </div>
              <p className="text-sm text-hint">
                {s.login ? `Логін: ${s.login} · ` : ""}
                {!s.isActive ? "⛔ вимкнено" : s.linked ? `✅ увійшов${s.lastLoginAt ? ` ${formatDateTime(s.lastLoginAt)}` : ""}` : "ще не входив"}
              </p>
              {!s.isSelf && (
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="secondary" onClick={() => staffAction(s, "reset")}>Новий пароль</Button>
                  {s.isActive && <Button variant="danger" onClick={() => staffAction(s, "deactivate")}>Вимкнути</Button>}
                </div>
              )}
            </Card>
          </li>
        ))}
      </ul>
      <Section title="Додати до команди">
        <Card className="space-y-3">
          <Field label="Імʼя"><TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Марія Коваль" /></Field>
          <div className="flex flex-wrap gap-2">
            {[["STAFF", "Працівник"], ["FIN", "Працівник · фінанси"], ["OWNER", "Власник"]].map(([v, l]) => (
              <Chip key={v} active={role === v} onClick={() => setRole(v!)}>{l}</Chip>
            ))}
          </div>
          <p className="text-xs text-hint">
            Працівник: замовлення, видача, повернення, огляд, прийом оплат. «Фінанси»: ще повернення й утримання застав, суми.
            Власник: усе, включно з каталогом, налаштуваннями й командою.
          </p>
          <Button block loading={busy} disabled={name.trim().length < 2} onClick={create}>Створити логін і пароль</Button>
        </Card>
      </Section>
    </div>
  );
}

// ───────────────────────────── Settings ─────────────────────────────

type Settings = {
  rental: { dayMode: string | null; minRentalHours: number | null; overduePenalty: null | { mode: "FIXED_PER_DAY"; amountPerDay: number } | { mode: "DAY_PRICE_PERCENT"; percent: number } };
  buffers: { beforeHours: number | null; afterHours: number | null };
  novaPoshta: { enabled: boolean; outboundTransitDays: number | null; returnTransitDays: number | null };
  pickup: { enabled: boolean; address: string | null; instructions: string | null; weekdays: number[]; openTime: string | null; closeTime: string | null; slotMinutes: number | null };
  prepayment: { enabled: boolean; holdMinutes: number | null };
  notifications: { returnReminderHours: number[] };
  community: { welcomeEnabled: boolean; welcomeDeleteMinutes: number };
  brand: { name: string };
};

const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Нд"];
const num = (v: string) => (v.trim() === "" ? null : Number(v));

export function ProfileCard({ me, onLogout }: { me: Me; onLogout: () => void }) {
  return (
    <Card className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-lg font-semibold">{me.staff.name}</p>
        <Badge tone={me.staff.role === "OWNER" ? "accent" : "neutral"}>{roleLabel(me.staff.role, me.staff.permissions)}</Badge>
      </div>
      {me.staff.login && <Row label="Логін" value={me.staff.login} />}
      <p className="text-xs text-hint">
        {me.staff.role === "OWNER"
          ? "Повний доступ: замовлення, гроші, каталог, налаштування, команда."
          : me.can.finance
            ? "Доступ: замовлення, видача/повернення, оплати й застави."
            : "Доступ: замовлення, видача/повернення, огляд, прийом оплат."}
      </p>
      {!me.ownerBootstrap && (
        <Button
          variant="secondary"
          block
          onClick={async () => {
            if (!(await confirmDialog("Вийти з панелі? Наступного разу знадобиться логін і пароль."))) return;
            await api.post("/api/admin/logout", {});
            onLogout();
          }}
        >
          Вийти
        </Button>
      )}
    </Card>
  );
}

export function BusinessSettings() {
  const query = useFetch<{ settings: Settings; integrations?: { cardPayments: boolean } }>("/api/admin/settings");
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data) return <Skeleton className="h-64" />;
  return (
    <>
      <Section title="Оплата карткою (monobank)">
        <Card>
          {query.data.integrations?.cardPayments ? (
            <p className="text-[15px]">✅ Підключено: клієнти бачать «Сплатити карткою» у своїх бронюваннях, оплати записуються в облік автоматично.</p>
          ) : (
            <p className="text-[15px] text-hint">
              Очікує налаштування: додайте токен monobank (web.monobank.ua → Еквайринг) у Railway → Variables → MONOBANK_TOKEN.
              До того клієнти платять як зараз, а ви відмічаєте оплату вручну.
            </p>
          )}
        </Card>
      </Section>
      <SettingsForm key={JSON.stringify(query.data.settings)} initial={query.data.settings} reload={query.reload} />
    </>
  );
}

function SettingsForm({ initial: s, reload }: { initial: Settings; reload: () => void }) {
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [v, setV] = useState({
    brand: s.brand.name,
    dayMode: s.rental.dayMode ?? "HOURS_24",
    minHours: String(s.rental.minRentalHours ?? ""),
    penaltyMode: s.rental.overduePenalty?.mode ?? "NONE",
    penaltyValue: s.rental.overduePenalty ? String(s.rental.overduePenalty.mode === "FIXED_PER_DAY" ? s.rental.overduePenalty.amountPerDay / 100 : s.rental.overduePenalty.percent) : "",
    after: String(s.buffers.afterHours ?? ""),
    pickupEnabled: s.pickup.enabled,
    address: s.pickup.address ?? "",
    instructions: s.pickup.instructions ?? "",
    weekdays: s.pickup.weekdays,
    open: s.pickup.openTime ?? "",
    close: s.pickup.closeTime ?? "",
    slot: String(s.pickup.slotMinutes ?? "30"),
    npEnabled: s.novaPoshta.enabled,
    npOut: String(s.novaPoshta.outboundTransitDays ?? ""),
    npBack: String(s.novaPoshta.returnTransitDays ?? ""),
    prepay: s.prepayment.enabled,
    holdMinutes: String(s.prepayment.holdMinutes ?? ""),
    reminders: s.notifications.returnReminderHours,
    welcome: s.community.welcomeEnabled,
    welcomeDelete: String(s.community.welcomeDeleteMinutes),
  });
  const set = <K extends keyof typeof v>(k: K, value: (typeof v)[K]) => setV((x) => ({ ...x, [k]: value }));
  const save = async (patch: Record<string, unknown>) => {
    setMsg(null);
    try {
      await api.patch("/api/admin/settings", patch);
      haptic("success");
      setMsg({ tone: "ok", text: "✅ Збережено" });
      reload();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: apiError(e) });
    }
  };
  const toggle = (label: string, value: boolean, onChange: (b: boolean) => void) => (
    <label className="flex items-center justify-between py-1 text-[15px]">
      {label}
      <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={value} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
  return (
    <div className="space-y-5">
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      <Section title="Нагадування клієнтам">
        <Card className="space-y-3">
          <p className="text-sm text-hint">За скільки годин до повернення нагадувати в Telegram (можна кілька):</p>
          <div className="flex flex-wrap gap-2">
            {[24, 12, 8, 4, 2].map((h) => (
              <Chip key={h} active={v.reminders.includes(h)} onClick={() => set("reminders", v.reminders.includes(h) ? v.reminders.filter((x) => x !== h) : [...v.reminders, h])}>
                {h} год
              </Chip>
            ))}
          </div>
          <Button variant="secondary" block onClick={() => save({ notifications: { returnReminderHours: v.reminders } })}>Зберегти нагадування</Button>
        </Card>
      </Section>
      <Section title="Оренда">
        <Card className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {[["HOURS_24", "Доба = 24 години"], ["NIGHTS", "За ночами"], ["CALENDAR_DAYS", "Календарні дні"]].map(([k, l]) => (
              <Chip key={k} active={v.dayMode === k} onClick={() => set("dayMode", k!)}>{l}</Chip>
            ))}
          </div>
          <Field label="Мінімальна оренда, годин"><TextInput inputMode="numeric" value={v.minHours} onChange={(e) => set("minHours", e.target.value)} /></Field>
          <Field label="Чистка після повернення, год"><TextInput inputMode="numeric" value={v.after} onChange={(e) => set("after", e.target.value)} /></Field>
          <p className="text-xs text-hint">Стільки часу костюм недоступний після повернення — на огляд і чистку перед наступною видачею.</p>
          <p className="text-sm text-hint">Штраф за прострочення:</p>
          <div className="flex flex-wrap gap-2">
            {[["NONE", "Немає"], ["FIXED_PER_DAY", "Фікс грн/доба"], ["DAY_PRICE_PERCENT", "% добової ціни"]].map(([k, l]) => (
              <Chip key={k} active={v.penaltyMode === k} onClick={() => set("penaltyMode", k! as typeof v.penaltyMode)}>{l}</Chip>
            ))}
          </div>
          {v.penaltyMode !== "NONE" && <TextInput inputMode="decimal" value={v.penaltyValue} onChange={(e) => set("penaltyValue", e.target.value)} placeholder={v.penaltyMode === "FIXED_PER_DAY" ? "грн за добу за екземпляр" : "відсоток"} />}
          <Button
            variant="secondary"
            block
            onClick={() =>
              save({
                rental: {
                  dayMode: v.dayMode,
                  minRentalHours: num(v.minHours),
                  overduePenalty:
                    v.penaltyMode === "NONE" ? null
                      : v.penaltyMode === "FIXED_PER_DAY" ? { mode: "FIXED_PER_DAY", amountPerDay: Math.round(Number(v.penaltyValue.replace(",", ".")) * 100) }
                        : { mode: "DAY_PRICE_PERCENT", percent: Number(v.penaltyValue.replace(",", ".")) },
                },
                buffers: { beforeHours: 0, afterHours: num(v.after) },
              })
            }
          >
            Зберегти правила оренди
          </Button>
        </Card>
      </Section>
      <Section title="Самовивіз">
        <Card className="space-y-3">
          {toggle("Самовивіз доступний", v.pickupEnabled, (b) => set("pickupEnabled", b))}
          <Field label="Адреса"><TextInput value={v.address} onChange={(e) => set("address", e.target.value)} /></Field>
          <Field label="Як нас знайти"><TextArea value={v.instructions} onChange={(e) => set("instructions", e.target.value)} /></Field>
          <div className="flex flex-wrap gap-2">
            {WEEKDAYS.map((d, i) => (
              <Chip key={d} active={v.weekdays.includes(i + 1)} onClick={() => set("weekdays", v.weekdays.includes(i + 1) ? v.weekdays.filter((x) => x !== i + 1) : [...v.weekdays, i + 1].sort())}>{d}</Chip>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Видача з"><TextInput type="time" value={v.open} onChange={(e) => set("open", e.target.value)} /></Field>
            <Field label="до"><TextInput type="time" value={v.close} onChange={(e) => set("close", e.target.value)} /></Field>
          </div>
          <div>
            <Field label="Крок запису, хв">
              <select value={v.slot} onChange={(e) => set("slot", e.target.value)} className="w-full rounded-2xl border border-line bg-bg px-3 py-3 text-[16px]">
                {["15", "30", "60"].map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </Field>
          </div>
          <Button
            variant="secondary"
            block
            onClick={() =>
              save({
                pickup: {
                  enabled: v.pickupEnabled, address: v.address.trim() || null, instructions: v.instructions.trim() || null,
                  weekdays: v.weekdays, openTime: v.open || null, closeTime: v.close || null, slotMinutes: Number(v.slot),
                },
              })
            }
          >
            Зберегти самовивіз
          </Button>
        </Card>
      </Section>
      <Section title="Нова Пошта">
        <Card className="space-y-3">
          {toggle("Доставка Новою Поштою", v.npEnabled, (b) => set("npEnabled", b))}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Днів до клієнта"><TextInput inputMode="numeric" value={v.npOut} onChange={(e) => set("npOut", e.target.value)} /></Field>
            <Field label="Днів назад"><TextInput inputMode="numeric" value={v.npBack} onChange={(e) => set("npBack", e.target.value)} /></Field>
          </div>
          <Button variant="secondary" block onClick={() => save({ novaPoshta: { enabled: v.npEnabled, outboundTransitDays: num(v.npOut), returnTransitDays: num(v.npBack) } })}>Зберегти Нову Пошту</Button>
        </Card>
      </Section>
      <Section title="Група в Telegram">
        <Card className="space-y-3">
          <p className="text-sm text-hint">
            Додайте клієнтського бота в групу адміністратором — він побачить нових учасників, привітає їх і запросить у бот
            (анкета і підписка на новини).
          </p>
          {toggle("Вітати нових учасників", v.welcome, (b) => set("welcome", b))}
          <Field label="Видаляти привітання через, хвилин (0 — не видаляти)">
            <TextInput inputMode="numeric" value={v.welcomeDelete} onChange={(e) => set("welcomeDelete", e.target.value)} />
          </Field>
          <Button variant="secondary" block onClick={() => save({ community: { welcomeEnabled: v.welcome, welcomeDeleteMinutes: Number(v.welcomeDelete || 0) } })}>
            Зберегти
          </Button>
        </Card>
      </Section>
      <Section title="Оплата">
        <Card className="space-y-3">
          {toggle("Скасовувати бронювання без оплати", v.prepay, (b) => set("prepay", b))}
          {v.prepay && <Field label="Час на оплату, хвилин"><TextInput inputMode="numeric" value={v.holdMinutes} onChange={(e) => set("holdMinutes", e.target.value)} /></Field>}
          <Button variant="secondary" block onClick={() => save({ prepayment: { enabled: v.prepay, holdMinutes: num(v.holdMinutes) } })}>Зберегти</Button>
        </Card>
      </Section>
      <Section title="Назва">
        <Card className="space-y-3">
          <TextInput value={v.brand} onChange={(e) => set("brand", e.target.value)} />
          <Button variant="secondary" block onClick={() => save({ brand: { name: v.brand.trim() } })}>Зберегти назву</Button>
        </Card>
      </Section>
    </div>
  );
}

export function AccessDenied({ text }: { text: string }) {
  return <EmptyState title="Немає доступу" text={text} />;
}

export { cx };
