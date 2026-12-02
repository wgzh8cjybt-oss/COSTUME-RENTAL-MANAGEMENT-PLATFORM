"use client";

import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { dobyUk, formatDate, formatDateTime, formatMoney, pick } from "@/client/format";
import { useFetch } from "@/client/use-fetch";
import { confirmDialog, haptic } from "@/client/telegram";
import { hoursList, notificationLabel } from "@/i18n/notification-labels";
import { normalizeUaPhone } from "@/lib/phone";
import { Badge, Button, Card, Chip, EmptyState, ErrorState, Field, InfoTip, Notice, Row, Section, Sheet, Skeleton, TextArea, TextInput, cx } from "@/ui/kit";
import { openExternal, openTelegram } from "@/client/telegram";
import { handoverProblemText, type HandoverProblem } from "@/i18n/handover-problems";
import { NP_STATUS_TEXT, NpConnectionBlock, NpCreateSheet, NpDocBlock, NpPlacePicker, type NpDoc, type NpPlace, type NpStatus } from "./admin-np";

/** Panel building blocks: login, roles, order actions, team, business settings (D-057). */

export type Me = {
  staff: { name: string; role: string; login: string | null; permissions: string[]; position?: string | null };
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
    case "VALIDATION": return reason === "no_username" ? "Спершу вкажіть Telegram-юзернейм працівника." : "Перевірте введені дані.";
    case "CONTROL_REQUIRED": return "Видача й відправка — тільки з перевіркою: заповніть «🔒 Перевірка» нижче.";
    case "CONTROL_MISMATCH": return "Перевірка не пройшла — нічого не видано. Подивіться, що не збіглося.";
    case "CONFLICT":
      if (reason === "username_taken") return "Цей Telegram-юзернейм уже є в команді.";
      if (reason === "already_linked") return "Працівник уже увійшов — привітання не потрібне.";
      return "Конфлікт: дані змінилися, оновіть сторінку.";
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
    pickupAddressMissing?: boolean;
    inspect: Array<{ unitId: string; inventoryNumber: string; inflatable: boolean }>;
    suggested: { prepayment: number; payment: number; deposit: number; depositHeld: number };
    /** The hand-over / shipment check (D-092); null when it is not the moment or not allowed. */
    handover: HandoverPlan | null;
    /** After the return check (D-096): what to do with the «завдаток». */
    depositDecision: { held: number; damaged: boolean; reasons: string[] } | null;
  };
  /** Checks of this order (D-092): the confirmation and any failed tries. */
  checks: CheckRow[];
  reminders: { hours: number[]; deadline: string; active: boolean };
  notifications: Array<{ templateKey: string; status: string; createdAt: string; sentAt: string | null }>;
  /** Nova Poshta waybill data (D-069); null for pickup and for finished orders. */
  waybillDraft: WaybillDraft | null;
  result?: { note?: string; link?: string; number?: string };
};

type WaybillParty = { name: string | null; phone: string | null; city: string | null; warehouse: string | null };
export type WaybillDraft = {
  kind: "RENTAL" | "SALE";
  sendDate: string | null;
  sender: WaybillParty;
  recipient: WaybillParty;
  parcel: {
    description: string; pieces: number; declaredValue: number | null; declaredFrom: "DEPOSIT" | "SALE" | "FORM";
    contents: Array<{ name: string; size: string; quantity: number; units: string[] }>;
    /** Typed when packing (D-072). */
    weightG: number | null; seats: number | null;
  };
  payer: "RECIPIENT" | "SENDER" | null;
  unpaid: { charge: number; deposit: number };
  returnTrip: { sendBy: string; from: WaybillParty; to: WaybillParty } | null;
  waybills: { outbound: string | null; return: string | null };
  missing: string[];
  /** Typed in the TTN card instead of taken from the order (D-074). */
  edited: { description: boolean; declaredValue: boolean; payer: boolean; sendDate: boolean };
  /** Nova Poshta API connection (D-078). */
  api: NpStatus;
  /** Cash on delivery: typed amount (kopecks), the owner's way of collecting it, what the customer still owes. */
  cod: { amount: number | null; method: "MONEY_TRANSFER" | "PAYMENT_CONTROL" | null; suggested: number };
  /** What creating through the API still lacks. */
  apiMissing: string[];
  refs: { city: string | null; warehouse: string | null };
  docs: { outbound: NpDoc | null; return: NpDoc | null };
};
export type WaybillCardBody = {
  recipientName: string; recipientPhone: string; city: string; warehouse: string; description: string | null; declaredValue: number | null;
  payer: "RECIPIENT" | "SENDER" | null; sendDate: string | null; weightG: number | null; seats: number | null;
  cityRef: string | null; warehouseRef: string | null; codAmount: number | null;
};

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now()));
const kop = (v: string) => Math.round(Number(v.replace(",", ".").replace(/\s/g, "")) * 100);

/** Button text for a status; a purchase is completed by handing it over / delivering it (D-066). */
function statusAction(s: string, b: PanelBooking["booking"]): string {
  if (s === "COMPLETED") return b.deliveryMethod === "PICKUP" ? "🤝 Видано покупцю" : "📬 Доставлено покупцю";
  return STATUS_ACTION[s] ?? s;
}

/** Runs an order action and hands back the fresh card (one place for the order page and the TTN page). */
function usePanelAct(bookingId: string, onChange: (d: PanelBooking) => void) {
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Runs the action and hands back what the server answered (null on an error, which is shown). */
  const actRaw = async (body: Record<string, unknown>, ok: string): Promise<PanelBooking["result"] | null> => {
    setBusy(true);
    setMsg(null);
    try {
      const fresh = await api.post<PanelBooking>(`/api/admin/bookings/${bookingId}`, body);
      haptic("success");
      const note = fresh.result?.note;
      const penalty = note?.startsWith("penalty:") ? ` Нараховано штраф ${formatMoney(Number(note.split(":")[1]))}.` : "";
      setMsg({ tone: "ok", text: `${ok}${penalty}${note === "completed" ? " Бронювання закрито." : ""}` });
      onChange(fresh);
      return fresh.result ?? {};
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: apiError(e) });
      return null;
    } finally {
      setBusy(false);
    }
  };
  const act = async (body: Record<string, unknown>, ok: string) => (await actRaw(body, ok)) !== null;
  return { act, actRaw, busy, msg };
}

/**
 * The TTN card with what can be done with it (D-074): on the order page and on its own page «Картка ТТН».
 * It is filled by itself from the customer's checkout data and the settings; staff only check it and add
 * weight and seats after packing.
 */
export function TtnCardPanel({ data, onChange }: { data: PanelBooking; onChange: (d: PanelBooking) => void }) {
  const { actions: a, booking: b } = data;
  const { act, actRaw, busy, msg } = usePanelAct(b.id, onChange);
  if (!data.waybillDraft) return null;
  const draft = data.waybillDraft;
  return (
    <div className="space-y-3">
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      <WaybillSection
        draft={draft}
        number={b.number}
        parcel={
          a.waybill ? (
            <ParcelForm
              key={`${draft.parcel.weightG}:${draft.parcel.seats}`}
              weightG={draft.parcel.weightG}
              seats={draft.parcel.seats}
              busy={busy}
              onSubmit={(weightG, seats) => act({ type: "parcel", weightG, seats }, "Вагу й місця збережено.")}
            />
          ) : null
        }
        form={a.waybill ? <WaybillForm busy={busy} rental={b.kind !== "SALE"} onSubmit={(direction, number) => act({ type: "waybill", direction, number }, "ТТН збережено.")} /> : null}
        busy={busy}
        onSaveCard={a.waybill ? (body) => act({ type: "waybillCard", ...body }, "Картку ТТН збережено.") : undefined}
        onNp={a.waybill ? actRaw : undefined}
      />
    </div>
  );
}

type HandoverPlan = {
  kind: "HANDOVER" | "SHIPMENT"; target: string;
  pieces: Array<{ inventoryNumber: string; name: unknown; sizeLabel: string }>;
  waybill: string | null; recipient: string | null;
  /** Pickup: the customer's name; they say the order number or phone digits. */
  customer?: string | null;
};
type CheckRow = { id: string; kind: "HANDOVER" | "SHIPMENT"; ok: boolean; staff: string | null; createdAt: string; reviewedAt: string | null; problems: HandoverProblem[] };

/**
 * «🔒 Перевірка перед видачею / відправкою» (owner 02.12.2026, D-092): the numbers from the costume tags and, for
 * Nova Poshta, the TTN and the recipient's phone from the parcel label. A mismatch stops the hand-over; the owner
 * sees it at once.
 */
function HandoverForm({ plan, bookingId, onChange }: { plan: HandoverPlan; bookingId: string; onChange: (d: PanelBooking) => void }) {
  const shipment = plan.kind === "SHIPMENT";
  const [numbers, setNumbers] = useState<string[]>(() => plan.pieces.map(() => ""));
  const [ttn, setTtn] = useState("");
  const [phone, setPhone] = useState("");
  const [customer, setCustomer] = useState("");
  const [problems, setProblems] = useState<HandoverProblem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = numbers.every((n) => n.trim()) && (shipment ? ttn.replace(/\D/g, "").length >= 6 && /^\d{4}$/.test(phone.trim()) : customer.trim().length > 0);
  const submit = async () => {
    setBusy(true);
    setProblems(null);
    setError(null);
    try {
      const fresh = await api.post<PanelBooking>(`/api/admin/bookings/${bookingId}`, {
        type: "handover", unitNumbers: numbers, ...(shipment ? { waybillNumber: ttn, phoneLast4: phone.trim() } : { customerCheck: customer.trim() }),
      });
      haptic("success");
      onChange(fresh);
    } catch (e) {
      haptic("error");
      const err = e as ApiError;
      if (err.code === "CONTROL_MISMATCH") setProblems((err.details as { problems?: HandoverProblem[] } | null)?.problems ?? []);
      else setError(apiError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={shipment ? "🔒 Перевірка перед відправкою" : "🔒 Перевірка перед видачею"}>
      <Card className="space-y-3">
        <div className="text-[15px]">
          <p className="font-semibold">Візьміть:</p>
          {plan.pieces.map((p, i) => <p key={i}>• {pick(p.name, "uk")} · {p.sizeLabel} — <b className="whitespace-nowrap">{p.inventoryNumber}</b></p>)}
        </div>
        <p className="text-sm text-hint">Перепишіть номер з бирки кожного костюма, який віддаєте, — так видно, що це саме він.</p>
        {plan.pieces.map((_, i) => (
          <Field key={i} label={plan.pieces.length > 1 ? `Номер з бирки, штука ${i + 1} з ${plan.pieces.length}` : "Номер з бирки"}>
            <TextInput
              value={numbers[i]}
              onChange={(e) => setNumbers((all) => all.map((v, k) => (k === i ? e.target.value : v)))}
              placeholder="напр. MOUSE-01-001"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
        ))}
        {!shipment && (
          <Field label={`Клієнт${plan.customer ? ` ${plan.customer}` : ""}: номер замовлення, який він називає (або 4 останні цифри його телефону)`}>
            <TextInput value={customer} onChange={(e) => setCustomer(e.target.value)} placeholder="напр. R-2026-000001 або 4567" autoCapitalize="characters" autoCorrect="off" spellCheck={false} />
          </Field>
        )}
        {shipment && (
          <>
            <Field label="Номер ТТН з наклейки на посилці"><TextInput inputMode="numeric" value={ttn} onChange={(e) => setTtn(e.target.value)} placeholder="20 4500 0000 0000" /></Field>
            <Field label={`Отримувач${plan.recipient ? ` ${plan.recipient}` : ""}: 4 останні цифри телефону з наклейки`}>
              <TextInput inputMode="numeric" maxLength={4} value={phone} onChange={(e) => setPhone(e.target.value.replace(/\D/g, ""))} placeholder="1234" />
            </Field>
          </>
        )}
        {problems && (
          <Notice tone="danger">
            <p className="font-semibold">Не збігається — {shipment ? "посилку не відправлено" : "костюм не видано"}:</p>
            {problems.map((p, i) => <p key={i}>• {handoverProblemText(p)}</p>)}
            <p className="mt-1 text-xs">Власник уже бачить це. Виправте й перевірте ще раз.</p>
          </Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        <Button block loading={busy} disabled={!ready} onClick={submit}>{shipment ? "✅ Перевірено — відправлено" : "✅ Перевірено — видано"}</Button>
      </Card>
    </Section>
  );
}

/**
 * «Завдаток після перевірки» (owner 02.12.2026, D-096): the costume is checked — return the deposit if all is fine,
 * keep it if something is damaged. One tap for the usual case; another amount — in «Гроші» below.
 */
function DepositDecision({ decision, busy, onSubmit }: {
  decision: { held: number; damaged: boolean; reasons: string[] }; busy: boolean; onSubmit: (b: Record<string, unknown>, ok: string) => Promise<boolean>;
}) {
  const [method, setMethod] = useState("CASH");
  const [key] = useState(newKey);
  const amount = formatMoney(decision.held);
  return (
    <Section title="Завдаток після перевірки">
      <Card className={cx("space-y-3", decision.damaged ? "ring-2 ring-danger/40" : "ring-2 ring-ok/40")}>
        {decision.damaged ? (
          <>
            <p className="font-semibold text-danger">⚠️ Є пошкодження — завдаток {amount} не повертається</p>
            {decision.reasons.map((r, i) => <p key={i} className="text-sm">• {r}</p>)}
            <Button
              variant="danger"
              block
              disabled={busy}
              onClick={async () => {
                if (!(await confirmDialog(`Утримати завдаток ${amount}? Клієнт отримає суму й причину.`))) return;
                await onSubmit({ type: "depositWithhold", amount: decision.held, reason: decision.reasons.join("; ").slice(0, 500), idempotencyKey: key }, `Завдаток ${amount} утримано, клієнт отримав причину.`);
              }}
            >
              ✋ Утримати завдаток {amount}
            </Button>
            <p className="text-xs text-hint">Утримати частину чи все ж повернути — у «Гроші» нижче.</p>
          </>
        ) : (
          <>
            <p className="font-semibold text-ok">✅ Костюм у порядку — поверніть завдаток {amount}</p>
            <div className="flex flex-wrap gap-2">
              {[["CASH", "Готівка"], ["CARD_TRANSFER", "Переказ на карту"], ["OTHER", "Інше"]].map(([v, l]) => (
                <Chip key={v} active={method === v} onClick={() => setMethod(v!)}>{l}</Chip>
              ))}
            </div>
            <Button block disabled={busy} onClick={() => onSubmit({ type: "depositRefund", amount: decision.held, method, idempotencyKey: key }, `Завдаток ${amount} повернено, клієнт отримав повідомлення.`)}>
              💸 Повернути завдаток {amount}
            </Button>
          </>
        )}
      </Card>
    </Section>
  );
}

/** Who handed the order over or sent it and when (the confirmation), and the tries that did not match (D-092). */
function ChecksHistory({ checks }: { checks: CheckRow[] }) {
  if (checks.length === 0) return null;
  return (
    <Section title="Перевірки видачі">
      <Card className="space-y-2">
        {checks.map((c) => (
          <div key={c.id} className="text-sm">
            <p className={c.ok ? "text-ok" : "text-danger"}>
              {c.ok ? (c.kind === "SHIPMENT" ? "✅ Відправлено, все збіглося" : "✅ Видано, все збіглося") : "⚠️ Не збіглося — не видано"}
              <span className="text-hint"> · {c.staff ?? "—"} · {formatDateTime(c.createdAt)}</span>
            </p>
            {c.problems.map((p, i) => <p key={i} className="text-hint">• {handoverProblemText(p)}</p>)}
          </div>
        ))}
      </Card>
    </Section>
  );
}

/** The owner's list of failed checks (D-092) on the orders screen: what, who, when; «Переглянуто». */
export function ControlProblems() {
  const query = useFetch<{ problems: Array<CheckRow & { bookingId: string; number: string }> }>("/api/admin/control");
  const [busy, setBusy] = useState<string | null>(null);
  const open = (query.data?.problems ?? []).filter((p) => !p.reviewedAt);
  if (open.length === 0) return null;
  return (
    <Card className="space-y-3 ring-2 ring-danger/50">
      <p className="font-semibold text-danger">⚠️ Помилки перевірки видачі: {open.length}</p>
      {open.map((p) => (
        <div key={p.id} className="space-y-1 border-t border-line pt-2 text-sm">
          <p>
            <a href={`/admin/orders/${p.bookingId}`} className="font-semibold text-accent">{p.number}</a>
            <span className="text-hint"> · {p.kind === "SHIPMENT" ? "відправка" : "видача"} · {p.staff ?? "—"} · {formatDateTime(p.createdAt)}</span>
          </p>
          {p.problems.map((x, i) => <p key={i}>• {handoverProblemText(x)}</p>)}
          <Button
            variant="secondary"
            loading={busy === p.id}
            onClick={async () => {
              setBusy(p.id);
              try {
                await api.post(`/api/admin/control/${p.id}`, {});
                haptic("success");
                query.reload();
              } finally {
                setBusy(null);
              }
            }}
          >
            Переглянуто
          </Button>
        </div>
      ))}
    </Card>
  );
}

export function OrderActions({ data, onChange }: { data: PanelBooking; onChange: (d: PanelBooking) => void }) {
  const { actions: a, booking: b } = data;
  const sale = b.kind === "SALE";
  const { act, busy, msg } = usePanelAct(b.id, onChange);

  return (
    <div className="space-y-4">
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      {a.handover && <HandoverForm key={`${a.handover.target}:${a.handover.pieces.map((p) => p.inventoryNumber).join(",")}`} plan={a.handover} bookingId={b.id} onChange={onChange} />}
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
      <ChecksHistory checks={data.checks ?? []} />
      {a.depositDecision && <DepositDecision decision={a.depositDecision} busy={busy} onSubmit={act} />}
      {a.inspect.map((u) => <InspectForm key={u.unitId} unit={u} busy={busy} onSubmit={(body) => act({ type: "inspect", unitId: u.unitId, ...body }, `Огляд ${u.inventoryNumber} збережено.`)} />)}
      {data.waybillDraft && <TtnCardPanel data={data} onChange={onChange} />}
      {a.money && <MoneyForm data={data} busy={busy} onSubmit={act} />}
      {a.prices && sale && <SalePriceForm key={b.saleAmount} data={data} busy={busy} onSubmit={act} />}
      {a.prices && !sale && <PricesForm key={`${b.rentAmount}:${b.depositAmount}:${b.prepaymentAmount}`} data={data} busy={busy} onSubmit={act} />}
      {a.waybill && !data.waybillDraft && <WaybillForm busy={busy} rental={!sale} onSubmit={(direction, number) => act({ type: "waybill", direction, number }, "ТТН збережено.")} />}
      {a.pickupAddress && (a.pickupAddressMissing ? (
        <TextAction
          title="📍 Надіслати адресу видачі"
          placeholder="Місто, вулиця, будинок; як знайти"
          button="Надіслати клієнту (бот і «Мої замовлення»)"
          busy={busy}
          onSubmit={(address) => act({ type: "pickupAddress", address }, "Адресу надіслано клієнту.")}
        />
      ) : (
        <TextAction title="Адреса видачі" placeholder="Нова адреса самовивозу" button="Змінити адресу (клієнт отримає сповіщення)" busy={busy} onSubmit={(address) => act({ type: "pickupAddress", address }, "Адресу оновлено.")} />
      ))}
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
  const [reason, setReason] = useState("");
  const onPerDay = (v: string) => {
    setPerDay(v);
    if (isUah(v)) setRent(uahText(kop(v) * days));
  };
  const onRent = (v: string) => {
    setRent(v);
    if (isUah(v)) setPerDay(uahText(Math.round(kop(v) / days)));
  };
  const valid = isUah(rent) && isUah(deposit) && reason.trim().length >= 3;
  const changed = valid && (kop(rent) !== b.rentAmount || kop(deposit) !== b.depositAmount);
  const submit = async () => {
    if (!(await confirmDialog(`Змінити ціни замовлення ${b.number}? Оренда ${rent} ₴, завдаток ${deposit} ₴. Клієнт отримає сповіщення.`))) return;
    await onSubmit(
      {
        type: "prices",
        ...(kop(rent) !== b.rentAmount ? { rentAmount: kop(rent) } : {}),
        ...(kop(deposit) !== b.depositAmount ? { depositAmount: kop(deposit) } : {}),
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
          <Button variant="secondary" block disabled={busy} onClick={() => setOpen(true)}>✏️ Змінити ціну за добу, оренду або завдаток</Button>
        ) : (
          <>
            <Field label="Ціна за добу (за все замовлення), грн"><TextInput inputMode="decimal" value={perDay} onChange={(e) => onPerDay(e.target.value)} /></Field>
            <Field label={`Оренда разом за ${days} ${dobyUk(days, true)}, грн`}><TextInput inputMode="decimal" value={rent} onChange={(e) => onRent(e.target.value)} /></Field>
            <Field label="Завдаток разом, грн"><TextInput inputMode="decimal" value={deposit} onChange={(e) => setDeposit(e.target.value)} /></Field>
            <Field label="Причина (бачить лише команда)"><TextInput value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. знижка постійному клієнту" /></Field>
            {!valid && (rent !== "" || deposit !== "") && reason.trim().length >= 3 && (
              <p className="px-1 text-xs text-danger">Суми — числа, до копійок: «1436,50».</p>
            )}
            <Button block disabled={!changed || busy} onClick={submit}>Зберегти нові ціни</Button>
            <Button variant="ghost" block disabled={busy} onClick={() => setOpen(false)}>Скасувати</Button>
            <p className="text-xs text-hint">
              Різниця в оренді записується в облік як коригування. Завдаток розподіляється між костюмами. Якщо потім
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
    ...(suggested.prepayment > 0 ? [{ type: "prepayment", label: "Передоплата отримана", suggested: suggested.prepayment }] : []),
    { type: "payment", label: "Оплата оренди", suggested: suggested.payment },
    { type: "deposit", label: "Завдаток отримано", suggested: suggested.deposit },
    ...(finance && suggested.depositHeld > 0
      ? [{ type: "depositRefund", label: "Повернути завдаток", suggested: suggested.depositHeld }, { type: "depositWithhold", label: "Утримати із завдатку", suggested: suggested.depositHeld }]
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
    if (type === "depositWithhold" && !(await confirmDialog(`Утримати ${amount} ₴ із завдатку?`))) return;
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
            ? "Передоплата зараховується в оплату: спочатку оренда, решта — у завдаток. "
            : ""}
          Завдаток — не дохід: обліковується окремо. Повторне натискання не створить дубль.
        </p>
      </Card>
    </Section>
  );
}

function WaybillForm({ busy, rental, onSubmit }: { busy: boolean; rental: boolean; onSubmit: (direction: string, number: string) => Promise<boolean> }) {
  const [direction, setDirection] = useState("OUTBOUND");
  const [number, setNumber] = useState("");
  return (
    <Card className="space-y-3">
      <p className="font-semibold">Вписати номер ТТН</p>
      {rental && (
        <div className="flex gap-2">
          <Chip active={direction === "OUTBOUND"} onClick={() => setDirection("OUTBOUND")}>До клієнта</Chip>
          <Chip active={direction === "RETURN"} onClick={() => setDirection("RETURN")}>Повернення</Chip>
        </div>
      )}
      <TextInput inputMode="numeric" placeholder="20450000000000" value={number} onChange={(e) => setNumber(e.target.value)} />
      <Button variant="secondary" block disabled={busy || number.replace(/\D/g, "").length < 10} onClick={async () => (await onSubmit(direction, number)) && setNumber("")}>Зберегти ТТН</Button>
      <p className="text-xs text-hint">Клієнт отримає номер для відстеження в боті.</p>
    </Card>
  );
}

const PAYER: Record<string, string> = { RECIPIENT: "Отримувач", SENDER: "Відправник (ви)" };
/** "+380671234567" → "+380 67 123 45 67" (copy keeps the plain number). */
const phoneText = (p: string) => (/^\+380\d{9}$/.test(p) ? `${p.slice(0, 4)} ${p.slice(4, 6)} ${p.slice(6, 9)} ${p.slice(9, 11)} ${p.slice(11)}` : p);
const SETTINGS_HINT = "заповніть у «Налаштуваннях» → «Нова Пошта»";

/**
 * Where waybills are made (owner 01.12.2026, D-069): every field of the Nova Poshta form, from the
 * order and the settings. A tap copies a value — to paste into the NP app or business account now;
 * after the API key is connected the same data goes to Nova Poshta by one button. Nothing is
 * made up: an empty field says where to fill it in.
 */
/** "1,5" / "1.5" kg → grams; null when not a number in 0.01…1000 kg. */
const kgToGrams = (v: string) => {
  const t = v.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,3})?$/.test(t)) return null;
  const g = Math.round(Number(t) * 1000);
  return g >= 10 && g <= 1_000_000 ? g : null;
};
const kgText = (g: number) => `${String(g / 1000).replace(".", ",")} кг`;

/**
 * Weight and seats of the parcel (owner 01.12.2026: «вводить при упаковке», D-072): typed by whoever packs
 * the order, then they are part of the TTN data.
 */
function ParcelForm({ weightG, seats, busy, onSubmit }: { weightG: number | null; seats: number | null; busy: boolean; onSubmit: (weightG: number, seats: number) => Promise<boolean> }) {
  const [editing, setEditing] = useState(weightG === null || seats === null);
  const [kg, setKg] = useState(weightG !== null ? String(weightG / 1000).replace(".", ",") : "");
  const [places, setPlaces] = useState(String(seats ?? 1));
  const grams = kgToGrams(kg);
  const n = /^\d{1,3}$/.test(places.trim()) ? Number(places) : 0;
  const valid = grams !== null && n >= 1 && n <= 100;
  if (!editing && weightG !== null && seats !== null) {
    return (
      <div className="flex items-center justify-between gap-3 py-1">
        <span className="text-hint">Вага, місця</span>
        <span className="flex items-center gap-3">
          <span className="font-medium">{kgText(weightG)} · {seats} {seats === 1 ? "місце" : seats < 5 ? "місця" : "місць"}</span>
          <button type="button" className="text-sm text-accent" onClick={() => setEditing(true)}>змінити</button>
        </span>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-2xl border border-dashed border-line p-3">
      <p className="text-sm font-medium">Після пакування: вага й кількість місць</p>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Вага, кг"><TextInput inputMode="decimal" value={kg} onChange={(e) => setKg(e.target.value)} placeholder="1,5" /></Field>
        <Field label="Місць"><TextInput inputMode="numeric" value={places} onChange={(e) => setPlaces(e.target.value)} /></Field>
      </div>
      <Button
        variant="secondary"
        block
        disabled={busy || !valid}
        onClick={async () => {
          if (grams !== null && (await onSubmit(grams, n))) setEditing(false);
        }}
      >
        Зберегти вагу й місця
      </Button>
    </div>
  );
}

/** One line of the TTN cover: a label above, the value (or what is missing) below. */
function CoverField({ label, value, missing }: { label: string; value: React.ReactNode; missing?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-hint">{label}</p>
      <p className={cx("break-words text-[14px] leading-snug", missing ? "text-warn" : "font-medium")}>{missing ? "не заповнено" : value}</p>
    </div>
  );
}

/**
 * The TTN card as a waybill «обкладинка» (owner 01.12.2026, D-074): sender and recipient side by side, the
 * parcel below, the TTN number on top — empty until it is created (by hand now, through the API later).
 */
export function TtnCover({ d }: { d: WaybillDraft }) {
  const place = (p: WaybillParty) => [p.city, p.warehouse].filter(Boolean).join(", ");
  const side = (title: string, p: WaybillParty) => (
    <div className="min-w-0 space-y-1.5 p-3">
      <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-accent">{title}</p>
      <p className={cx("break-words text-[14px] font-semibold leading-snug", !p.name && "font-normal text-warn")}>{p.name ?? "ПІБ не заповнено"}</p>
      <p className={cx("text-[13px]", !p.phone && "text-warn")}>{p.phone ? phoneText(p.phone) : "телефон не заповнено"}</p>
      <p className={cx("break-words text-[13px] leading-snug", !(p.city && p.warehouse) && "text-warn")}>{place(p) || "місто й відділення не заповнено"}</p>
    </div>
  );
  return (
    <div className="overflow-hidden rounded-3xl border border-line bg-bg">
      <div className="flex items-center justify-between gap-3 bg-accent px-4 py-2.5 text-white">
        <span className="min-w-0">
          <span className="block whitespace-nowrap font-display text-[12px] font-bold uppercase tracking-[0.1em]">Експрес-накладна</span>
          <span className="block text-[11px] opacity-80">Нова Пошта</span>
        </span>
        <span className="shrink-0 text-right font-mono text-[13px] font-semibold">{d.waybills.outbound ? `№ ${d.waybills.outbound}` : "№ —"}</span>
      </div>
      {!d.waybills.outbound && <p className="border-b border-line px-4 py-1.5 text-[12px] text-hint">Номер з’явиться, коли ТТН буде створено.</p>}
      <div className="grid grid-cols-2 divide-x divide-line">
        {side("Відправник", d.sender)}
        {side("Одержувач", d.recipient)}
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 border-t border-line p-3">
        <CoverField label="Дата відправки" value={d.sendDate ? formatDate(d.sendDate) : ""} missing={!d.sendDate} />
        <CoverField label="Платник" value={d.payer ? PAYER[d.payer] : ""} missing={!d.payer} />
        <CoverField label="Опис" value={d.parcel.description} />
        <CoverField label="Кількість" value={`${d.parcel.pieces} шт. · посилка`} />
        <CoverField label="Оголошена вартість" value={d.parcel.declaredValue !== null ? formatMoney(d.parcel.declaredValue) : ""} missing={d.parcel.declaredValue === null} />
        <CoverField
          label="Вага · місць"
          value={d.parcel.weightG !== null && d.parcel.seats !== null ? `${kgText(d.parcel.weightG)} · ${d.parcel.seats}` : ""}
          missing={d.parcel.weightG === null || d.parcel.seats === null}
        />
        {d.cod.amount !== null && (
          <div className="col-span-2">
            <CoverField label="Післяплата" value={`${formatMoney(d.cod.amount)}${d.cod.method ? ` · ${COD_METHOD[d.cod.method].toLowerCase()}` : ""}`} />
          </div>
        )}
      </div>
    </div>
  );
}

const COD_METHOD = { MONEY_TRANSFER: "Грошовий переказ", PAYMENT_CONTROL: "Контроль оплати" } as const;

const uahInput = (kopecks: number | null) => (kopecks === null ? "" : (kopecks / 100).toFixed(kopecks % 100 ? 2 : 0).replace(".", ","));

/**
 * The form behind «✏️ Заповнити картку ТТН» (D-074): the customer's checkout data and the parcel, prefilled;
 * what is saved here is what the TTN card shows and what the TTN gets.
 */
function WaybillCardForm({ d, busy, onClose, onSave }: { d: WaybillDraft; busy: boolean; onClose: () => void; onSave: (b: WaybillCardBody) => Promise<boolean> }) {
  const [v, setV] = useState({
    name: d.recipient.name ?? "", phone: d.recipient.phone ?? "", city: d.recipient.city ?? "", warehouse: d.recipient.warehouse ?? "",
    cityRef: d.refs.city, warehouseRef: d.refs.warehouse,
    sendDate: d.sendDate ?? "", description: d.parcel.description, declared: uahInput(d.parcel.declaredValue), payer: d.payer ?? "",
    kg: d.parcel.weightG !== null ? String(d.parcel.weightG / 1000).replace(".", ",") : "", seats: d.parcel.seats !== null ? String(d.parcel.seats) : "",
    cod: uahInput(d.cod.amount),
  });
  // With the Nova Poshta key the city and branch are picked from its list (D-078).
  const picker = d.api !== "NO_KEY";
  const set = <K extends keyof typeof v>(k: K, value: (typeof v)[K]) => setV((x) => ({ ...x, [k]: value }));
  const phone = normalizeUaPhone(v.phone);
  const declared = v.declared.trim() ? kop(v.declared) : null;
  const grams = v.kg.trim() ? kgToGrams(v.kg) : null;
  const seats = v.seats.trim() ? Number(v.seats) : null;
  const cod = v.cod.trim() ? kop(v.cod) : null;
  const errors = {
    cod: v.cod.trim() !== "" && !(cod !== null && Number.isFinite(cod) && cod >= 100),
    name: v.name.trim().length < 3, phone: !phone, city: v.city.trim().length < 2, warehouse: !v.warehouse.trim(),
    declared: v.declared.trim() !== "" && !(declared !== null && Number.isFinite(declared) && declared >= 100),
    kg: v.kg.trim() !== "" && grams === null, seats: v.seats.trim() !== "" && !(Number.isInteger(seats) && seats! >= 1 && seats! <= 100),
    description: v.description.trim().length > 0 && v.description.trim().length < 2,
  };
  const valid = !Object.values(errors).some(Boolean);
  const save = async () => {
    const ok = await onSave({
      recipientName: v.name.trim(), recipientPhone: phone!, city: v.city.trim(), warehouse: v.warehouse.trim(),
      description: v.description.trim() || null, declaredValue: declared, payer: (v.payer || null) as WaybillCardBody["payer"],
      sendDate: v.sendDate || null, weightG: grams, seats, cityRef: v.cityRef, warehouseRef: v.warehouseRef, codAmount: cod,
    });
    if (ok) onClose();
  };
  return (
    <Sheet
      open
      title="Картка ТТН"
      onClose={onClose}
      footer={<div className="pb-3"><Button block loading={busy} disabled={!valid} onClick={save}>Зберегти в картку ТТН</Button></div>}
    >
      <div className="space-y-4">
        <p className="text-sm text-hint">Дані клієнта з оформлення вже тут — перевірте й доповніть. Збережене одразу видно в картці ТТН.</p>
        <section className="space-y-3">
          <p className="text-[13px] font-semibold uppercase tracking-wide text-hint">Одержувач</p>
          <Field label="ПІБ" error={errors.name ? "Прізвище та імʼя" : undefined}><TextInput value={v.name} onChange={(e) => set("name", e.target.value)} /></Field>
          <Field label="Телефон" error={errors.phone ? "Номер у форматі +380…" : undefined}>
            <TextInput type="tel" inputMode="tel" value={v.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+380 67 123 45 67" />
          </Field>
          {picker ? (
            <NpPlacePicker
              value={{ city: v.city, cityRef: v.cityRef, warehouse: v.warehouse, warehouseRef: v.warehouseRef }}
              onChange={(p: NpPlace) => setV((x) => ({ ...x, ...p }))}
            />
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Місто" error={errors.city ? "Місто" : undefined}><TextInput value={v.city} onChange={(e) => setV((x) => ({ ...x, city: e.target.value, cityRef: null, warehouseRef: null }))} /></Field>
              <Field label="Відділення / поштомат" error={errors.warehouse ? "Відділення" : undefined}><TextInput value={v.warehouse} onChange={(e) => setV((x) => ({ ...x, warehouse: e.target.value, warehouseRef: null }))} /></Field>
            </div>
          )}
        </section>
        <section className="space-y-3">
          <p className="text-[13px] font-semibold uppercase tracking-wide text-hint">Відправлення</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Дата відправки"><TextInput type="date" value={v.sendDate} onChange={(e) => set("sendDate", e.target.value)} /></Field>
            <Field label="Оголошена вартість, грн" error={errors.declared ? "Сума від 1 грн" : undefined}>
              <TextInput inputMode="decimal" value={v.declared} onChange={(e) => set("declared", e.target.value)} />
            </Field>
          </div>
          <Field label="Опис" error={errors.description ? "Хоча б 2 символи" : undefined}><TextInput value={v.description} onChange={(e) => set("description", e.target.value)} /></Field>
          <div>
            <p className="px-1 pb-1.5 text-sm font-medium text-hint">Платник доставки</p>
            <div className="flex flex-wrap gap-2">
              {[["RECIPIENT", "Отримувач"], ["SENDER", "Відправник (ви)"]].map(([k, l]) => (
                <Chip key={k} active={v.payer === k} onClick={() => set("payer", v.payer === k ? "" : k!)}>{l}</Chip>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Вага, кг" error={errors.kg ? "Наприклад 1,5" : undefined}><TextInput inputMode="decimal" value={v.kg} onChange={(e) => set("kg", e.target.value)} placeholder="після пакування" /></Field>
            <Field label="Місць" error={errors.seats ? "Від 1 до 100" : undefined}><TextInput inputMode="numeric" value={v.seats} onChange={(e) => set("seats", e.target.value)} placeholder="1" /></Field>
          </div>
          <Field label="Післяплата, грн" error={errors.cod ? "Сума від 1 грн" : undefined}>
            <TextInput inputMode="decimal" value={v.cod} onChange={(e) => set("cod", e.target.value)} placeholder="порожньо — без післяплати" />
          </Field>
          <div className="flex flex-wrap gap-2">
            {d.cod.suggested > 0 && <Chip active={cod === d.cod.suggested} onClick={() => set("cod", uahInput(d.cod.suggested))}>Борг клієнта: {formatMoney(d.cod.suggested)}</Chip>}
            {v.cod.trim() !== "" && <Chip onClick={() => set("cod", "")}>Без післяплати</Chip>}
          </div>
          {picker && v.cod.trim() !== "" && !d.cod.method && (
            <p className="px-1 text-xs text-warn">Спосіб післяплати не обрано в «Налаштуваннях» → «Нова Пошта» — поки що в ТТН вона не потрапить.</p>
          )}
        </section>
      </div>
    </Sheet>
  );
}

type NpAct = (body: Record<string, unknown>, ok: string) => Promise<PanelBooking["result"] | null>;

/** What the waybill still lacks, in words (D-074/D-078). */
const NP_GAPS: Record<string, string> = {
  "recipient.name": "ПІБ одержувача", "recipient.phone": "телефон одержувача", "recipient.city": "місто одержувача", "recipient.warehouse": "відділення одержувача",
  "sender.name": "відправника (Налаштування)", "sender.phone": "відправника (Налаштування)", "sender.city": "відправника (Налаштування)", "sender.warehouse": "відправника (Налаштування)",
  payer: "платника", declaredValue: "оголошену вартість", sendDate: "дату відправки", "parcel.weight": "вагу", "parcel.seats": "кількість місць",
  "recipient.cityRef": "місто зі списку НП", "recipient.warehouseRef": "відділення зі списку НП", "recipient.fullName": "прізвище та ім’я одержувача",
};

/**
 * Creating, printing and cancelling waybills through the Nova Poshta API (D-078). Without the key — or
 * until the card is complete — the button says what is missing; the number can still be typed by hand below.
 */
function NpActions({ d, busy, onNp }: { d: WaybillDraft; busy: boolean; onNp?: NpAct }) {
  const [sheet, setSheet] = useState<"OUTBOUND" | "RETURN" | null>(null);
  const ready = d.api === "READY";
  const connected = d.api !== "NO_KEY";
  const gaps = [...new Set([...d.missing, ...d.apiMissing].map((k) => NP_GAPS[k] ?? k))];
  const print = async (doc: NpDoc) => {
    const r = await onNp?.({ type: "npPrint", waybillId: doc.id }, "ТТН відкривається для друку.");
    if (r?.link) openExternal(new URL(r.link, window.location.origin).toString());
  };
  const cancel = async (doc: NpDoc) => {
    if (await confirmDialog(`Скасувати ТТН ${doc.number} у Новій Пошті? Вона залишиться в історії замовлення.`)) {
      await onNp?.({ type: "npCancel", waybillId: doc.id }, "ТТН скасовано.");
    }
  };
  const place = (p: WaybillParty) => [p.city, p.warehouse].filter(Boolean).join(", ") || "—";
  const who = (p: WaybillParty) => [p.name, p.phone ? phoneText(p.phone) : null].filter(Boolean).join(", ") || "—";
  const parcel = `${d.parcel.weightG !== null ? kgText(d.parcel.weightG) : "—"} · місць ${d.parcel.seats ?? "—"}`;
  const preview = (direction: "OUTBOUND" | "RETURN"): Array<[string, string]> =>
    direction === "OUTBOUND"
      ? [
          ["Звідки", place(d.sender)], ["Куди", place(d.recipient)], ["Одержувач", who(d.recipient)],
          ["Дата відправки", d.sendDate ? formatDate(d.sendDate) : "—"], ["Опис", `${d.parcel.description}, ${d.parcel.pieces} шт.`],
          ["Вага", parcel], ["Оголошена вартість", d.parcel.declaredValue !== null ? formatMoney(d.parcel.declaredValue) : "—"],
          ["Платник доставки", (d.payer && PAYER[d.payer]) || "—"],
          ["Післяплата", d.cod.amount !== null && d.cod.method ? `${formatMoney(d.cod.amount)} · ${COD_METHOD[d.cod.method].toLowerCase()}` : "немає"],
        ]
      : [
          ["Звідки (клієнт здає)", place(d.recipient)], ["Куди (вам)", place(d.sender)], ["Здає", who(d.recipient)],
          ["Дата відправки", d.returnTrip ? formatDate(d.returnTrip.sendBy) : "—"], ["Вага", parcel],
          ["Оголошена вартість", d.parcel.declaredValue !== null ? formatMoney(d.parcel.declaredValue) : "—"],
          ["Платник доставки", d.payer === "SENDER" ? "Ви — при отриманні" : "Клієнт — при відправці"],
        ];
  const hint = !ready
    ? d.api === "NO_KEY"
      ? "Номер ТТН створюватиметься тут кнопкою, коли ви підключите ключ API Нової Пошти — з даних цієї картки. Поки що створіть ТТН у застосунку чи кабінеті НП і впишіть номер нижче."
      : NP_STATUS_TEXT[d.api]
    : gaps.length
      ? `Щоб створити ТТН, доповніть у «✏️ Заповнити»: ${gaps.join(", ")}.`
      : "Перевірте дані й підтвердіть — Нова Пошта створить накладну, номер з’явиться тут.";
  return (
    <div className="space-y-2">
      {d.docs.outbound ? (
        <NpDocBlock title="ТТН клієнту" doc={d.docs.outbound} connected={connected && Boolean(onNp)} busy={busy} onPrint={() => print(d.docs.outbound!)} onCancel={() => cancel(d.docs.outbound!)} />
      ) : (
        <>
          <Button block disabled={!ready || gaps.length > 0 || !onNp || busy} onClick={() => setSheet("OUTBOUND")}>Створити ТТН</Button>
          <p className="text-xs text-hint">{hint}</p>
        </>
      )}
      {d.kind === "RENTAL" && d.docs.return && (
        <NpDocBlock title="ТТН повернення" doc={d.docs.return} connected={connected && Boolean(onNp)} busy={busy} onPrint={() => print(d.docs.return!)} onCancel={() => cancel(d.docs.return!)} />
      )}
      {d.kind === "RENTAL" && !d.docs.return && d.docs.outbound && ready && onNp && (
        <>
          <Button variant="secondary" block disabled={busy || gaps.length > 0} onClick={() => setSheet("RETURN")}>↩️ Створити ТТН повернення</Button>
          <p className="text-xs text-hint">Клієнт отримає номер у боті й просто здасть посилку у своєму відділенні.</p>
        </>
      )}
      {sheet && onNp && (
        <NpCreateSheet
          direction={sheet}
          lines={preview(sheet)}
          busy={busy}
          onClose={() => setSheet(null)}
          onConfirm={async (idempotencyKey) =>
            (await onNp({ type: "npCreate", direction: sheet, idempotencyKey }, sheet === "OUTBOUND" ? "ТТН створено." : "ТТН повернення створено — клієнт отримає номер у боті.")) !== null
          }
        />
      )}
    </div>
  );
}

function WaybillSection({ draft: d, number, parcel, form, busy, onSaveCard, onNp }: {
  draft: WaybillDraft; number: string; parcel: React.ReactNode; form: React.ReactNode; busy: boolean;
  onSaveCard?: (b: WaybillCardBody) => Promise<boolean>; onNp?: NpAct;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [fields, setFields] = useState(false);
  const rental = d.kind === "RENTAL";
  const copy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        haptic("light");
        setCopied(key);
        setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
      },
      () => setCopied(null),
    );
  };
  const value = (key: string, v: string | null, opts: { copyAs?: string; empty?: string } = {}) =>
    v ? (
      <button type="button" onClick={() => copy(key, opts.copyAs ?? v)} className="text-right font-medium text-fg active:opacity-60">
        {v.includes(" ") ? v.slice(0, v.lastIndexOf(" ") + 1) : ""}
        {/* The copy mark stays with the last word. */}
        <span className="whitespace-nowrap">
          {v.includes(" ") ? v.slice(v.lastIndexOf(" ") + 1) : v}
          <span className={cx("ml-1 text-xs", copied === key ? "text-ok" : "text-hint")}>{copied === key ? "✓" : "⧉"}</span>
        </span>
      </button>
    ) : (
      <span className="text-right text-sm text-warn">{opts.empty ?? SETTINGS_HINT}</span>
    );
  const party = (prefix: string, p: WaybillParty, empty?: string) => (
    <>
      <Row label="ПІБ" value={value(`${prefix}.name`, p.name, { empty })} />
      <Row label="Телефон" value={value(`${prefix}.phone`, p.phone ? phoneText(p.phone) : null, { copyAs: p.phone ?? undefined, empty })} />
      <Row label="Місто" value={value(`${prefix}.city`, p.city, { empty })} />
      <Row label="Відділення / поштомат" value={value(`${prefix}.warehouse`, p.warehouse, { empty })} />
    </>
  );
  const contents = d.parcel.contents.map((c) => `${c.name} · ${c.size}${c.quantity > 1 ? ` × ${c.quantity}` : ""}${c.units.length ? ` (${c.units.join(", ")})` : ""}`);
  const allText = [
    `ТТН для замовлення ${number}`,
    d.sendDate && `Дата відправки: ${formatDate(d.sendDate)}`,
    `Відправник: ${[d.sender.name, d.sender.phone, d.sender.city, d.sender.warehouse].filter(Boolean).join(", ") || "—"}`,
    `Отримувач: ${d.recipient.name ?? "—"}`,
    `Телефон отримувача: ${d.recipient.phone ?? "—"}`,
    `Місто: ${d.recipient.city ?? "—"}`,
    `Відділення: ${d.recipient.warehouse ?? "—"}`,
    `Опис: ${d.parcel.description}, ${d.parcel.pieces} шт.`,
    `Склад: ${contents.join("; ")}`,
    d.parcel.declaredValue !== null && `Оголошена вартість: ${d.parcel.declaredValue / 100} грн`,
    d.payer && `Платник доставки: ${PAYER[d.payer]?.toLowerCase()}`,
    d.parcel.weightG !== null && `Вага: ${kgText(d.parcel.weightG)}`,
    d.parcel.seats !== null && `Кількість місць: ${d.parcel.seats}`,
    d.cod.amount !== null && `Післяплата: ${d.cod.amount / 100} грн`,
    d.returnTrip && `Повернення: клієнт відправляє не пізніше ${formatDate(d.returnTrip.sendBy)} на ${[d.sender.city, d.sender.warehouse].filter(Boolean).join(", ") || "—"}`,
  ].filter(Boolean).join("\n");
  const unpaid = d.unpaid.charge + d.unpaid.deposit;

  return (
    <Section
      id="ttn"
      title="ТТН Нової Пошти"
      action={
        <InfoTip title="Як створити ТТН">
          <p><b>Картка ТТН</b> — це дані накладної. Що клієнт вказав при оформленні, вже в ній; «✏️ Заповнити» — перевірити й доповнити (вагу, місця, дату).</p>
          <p><b>Зараз:</b> відкрийте застосунок або бізнес-кабінет Нової Пошти → «Створити відправлення» і перенесіть дані: «📋 Скопіювати» (усе разом) або поля по одному.</p>
          <p>Після створення впишіть номер ТТН нижче — клієнт отримає його в боті, а замовлення можна позначити «Відправлено».</p>
          <p><b>Після підключення ключа API</b> ТТН створюватиметься тут кнопкою «Створити ТТН» з цих самих даних: ви перевіряєте — і підтверджуєте.</p>
          <p>Вагу й кількість місць упишіть тут після пакування — вони теж потрапляють у дані ТТН.</p>
        </InfoTip>
      }
    >
      <Card className="space-y-3">
        {unpaid > 0 && (
          <Notice tone="warn">
            Перед відправкою перевірте оплату. Ще не сплачено:{" "}
            {[d.unpaid.charge > 0 && `${rental ? "оренда" : "покупка"} ${formatMoney(d.unpaid.charge)}`, d.unpaid.deposit > 0 && `завдаток ${formatMoney(d.unpaid.deposit)}`]
              .filter(Boolean)
              .join(", ")}
            .
          </Notice>
        )}
        <TtnCover d={d} />
        {rental && !d.waybills.return && <Row label="ТТН повернення" value={<span className="text-hint">ще немає</span>} />}
        <div className="grid grid-cols-2 gap-2">
          {onSaveCard && <Button onClick={() => setEditing(true)}>✏️ Заповнити</Button>}
          <Button variant="secondary" className={cx(!onSaveCard && "col-span-2")} onClick={() => copy("all", allText)}>{copied === "all" ? "✓ Скопійовано" : "📋 Скопіювати"}</Button>
        </div>
        <NpActions d={d} busy={busy} onNp={onNp} />
        {parcel}
        <button type="button" className="w-full py-1 text-center text-sm font-medium text-accent" onClick={() => setFields((x) => !x)}>
          {fields ? "Сховати поля для копіювання ▲" : "Поля для копіювання по одному ▼"}
        </button>
        {fields && (
        <>
        <div className="space-y-1">
          <p className="pt-1 text-[13px] font-semibold uppercase tracking-wide text-hint">Відправлення</p>
          <Row label="Дата відправки" value={value("sendDate", d.sendDate ? formatDate(d.sendDate) : null, { empty: "вкажіть «Днів до клієнта» в Налаштуваннях" })} />
          <Row label="Тип" value={<span className="font-medium">Посилка</span>} />
          <Row label="Опис" value={value("description", d.parcel.description)} />
          <Row label="Кількість" value={<span className="font-medium">{d.parcel.pieces} шт.</span>} />
          <Row
            label={d.parcel.declaredFrom === "SALE" ? "Оголошена вартість (ціна покупки)" : "Оголошена вартість (завдаток)"}
            value={value("declaredValue", d.parcel.declaredValue !== null ? formatMoney(d.parcel.declaredValue) : null, {
              copyAs: d.parcel.declaredValue !== null ? String(d.parcel.declaredValue / 100) : undefined, empty: "вкажіть вручну",
            })}
          />
          <Row label="Платник доставки" value={d.payer ? <span className="font-medium">{PAYER[d.payer]}</span> : <span className="text-right text-sm text-warn">{SETTINGS_HINT}</span>} />
          <Row
            label="Вага, місця"
            value={d.parcel.weightG !== null && d.parcel.seats !== null ? `${kgText(d.parcel.weightG)} · ${d.parcel.seats}` : <span className="text-sm text-hint">при пакуванні</span>}
          />
        </div>
        <div className="space-y-1 border-t border-line pt-2">
          <p className="pt-1 text-[13px] font-semibold uppercase tracking-wide text-hint">Отримувач</p>
          {party("recipient", d.recipient, "немає в замовленні — уточніть у клієнта")}
        </div>
        <div className="space-y-1 border-t border-line pt-2">
          <p className="pt-1 text-[13px] font-semibold uppercase tracking-wide text-hint">Відправник</p>
          {party("sender", d.sender)}
        </div>
        <div className="space-y-1 border-t border-line pt-2">
          <p className="pt-1 text-[13px] font-semibold uppercase tracking-wide text-hint">Що покласти в посилку</p>
          <ul className="space-y-0.5 text-[15px]">
            {contents.map((c) => <li key={c}>• {c}</li>)}
          </ul>
        </div>
        {d.returnTrip && (
          <div className="space-y-1 border-t border-line pt-2">
            <p className="pt-1 text-[13px] font-semibold uppercase tracking-wide text-hint">Повернення від клієнта</p>
            <Row label="Відправляє не пізніше" value={<span className="font-medium">{formatDate(d.returnTrip.sendBy)}</span>} />
            <Row label="Звідки" value={<span className="text-right">{[d.returnTrip.from.city, d.returnTrip.from.warehouse].filter(Boolean).join(", ") || "—"}</span>} />
            <Row label="Куди" value={[d.returnTrip.to.city, d.returnTrip.to.warehouse].some(Boolean) ? <span className="text-right">{[d.returnTrip.to.city, d.returnTrip.to.warehouse].filter(Boolean).join(", ")}</span> : <span className="text-right text-sm text-warn">{SETTINGS_HINT}</span>} />
          </div>
        )}
        </>
        )}
      </Card>
      {form}
      {editing && onSaveCard && <WaybillCardForm d={d} busy={busy} onClose={() => setEditing(false)} onSave={onSaveCard} />}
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

type StaffRow = {
  id: string; name: string; role: string; permissions: string[]; login: string | null; isActive: boolean; linked: boolean; lastLoginAt: string | null; isSelf: boolean;
  /** Only the owner sees «Видалити» (D-068); never for themselves or the main owner. */
  canDelete: boolean;
  /** D-089: the username and the position go into the welcome; the rest is for the owner only. */
  telegramUsername: string | null; position: string | null; phone: string | null; homeAddress: string | null;
  registrationAddress: string | null; notes: string | null; welcomeSentAt: string | null; welcomePending: boolean;
};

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

const USERNAME_RE = /^[a-z][a-z0-9_]{3,31}$/;
/** «@Max_Koval», «t.me/max_koval» → «max_koval» (the server does the same). */
const cleanUsername = (v: string) => v.trim().replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, "").replace(/^@/, "").toLowerCase();

type ProfileDraft = { name: string; telegramUsername: string; position: string; phone: string; homeAddress: string; registrationAddress: string; notes: string };
const EMPTY_PROFILE: ProfileDraft = { name: "", telegramUsername: "", position: "", phone: "", homeAddress: "", registrationAddress: "", notes: "" };
const draftOf = (s: StaffRow): ProfileDraft => ({
  name: s.name, telegramUsername: s.telegramUsername ? `@${s.telegramUsername}` : "", position: s.position ?? "", phone: s.phone ?? "",
  homeAddress: s.homeAddress ?? "", registrationAddress: s.registrationAddress ?? "", notes: s.notes ?? "",
});

function profileProblem(d: ProfileDraft): string | null {
  if (d.name.trim().length < 2) return "Вкажіть прізвище та імʼя.";
  const u = cleanUsername(d.telegramUsername);
  if (u && !USERNAME_RE.test(u)) return "Telegram-юзернейм — як у профілі Telegram: латиниця, цифри й _, від 4 до 32 символів.";
  if (d.phone.trim() && !normalizeUaPhone(d.phone)) return "Телефон — український номер: +380…";
  return null;
}

/** What goes to the server: "" clears a field; the username without «@». */
const profilePayload = (d: ProfileDraft) => ({
  name: d.name.trim(), telegramUsername: cleanUsername(d.telegramUsername), position: d.position, phone: d.phone,
  homeAddress: d.homeAddress, registrationAddress: d.registrationAddress, notes: d.notes,
});

function ProfileFields({ draft, set }: { draft: ProfileDraft; set: (k: keyof ProfileDraft, v: string) => void }) {
  return (
    <>
      <Field label="Прізвище та імʼя"><TextInput value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="Коваль Максим" /></Field>
      <Field label="Telegram-юзернейм">
        <TextInput
          value={draft.telegramUsername}
          onChange={(e) => set("telegramUsername", e.target.value)}
          placeholder="@username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </Field>
      <Field label="Посада"><TextInput value={draft.position} onChange={(e) => set("position", e.target.value)} placeholder="напр. менеджер з видачі" /></Field>
      <p className="px-1 pt-1 text-sm font-semibold">🔒 Лише для вас — працівник цього не отримає</p>
      <Field label="Телефон"><TextInput inputMode="tel" value={draft.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+380 67 123 45 67" /></Field>
      <Field label="Адреса проживання"><TextInput value={draft.homeAddress} onChange={(e) => set("homeAddress", e.target.value)} /></Field>
      <Field label="Місце реєстрації (прописка)"><TextInput value={draft.registrationAddress} onChange={(e) => set("registrationAddress", e.target.value)} /></Field>
      <Field label="Нотатки"><TextArea rows={3} value={draft.notes} onChange={(e) => set("notes", e.target.value)} /></Field>
    </>
  );
}

/** «📨 Надіслати посилання на бот»: Telegram's share sheet — the owner picks the person's chat (D-089). */
function ShareBotLink({ botLink, name }: { botLink: string | null; name: string }) {
  if (!botLink) return <p className="text-xs text-hint">Адмін-бот ще не налаштовано — посилання зʼявиться, коли його підключать.</p>;
  const text = "Привіт! Це бот нашої команди — відкрий і натисни «Старт»: там чекає привітання з даними для входу.";
  return (
    <Button variant="secondary" block onClick={() => openTelegram(`https://t.me/share/url?url=${encodeURIComponent(botLink)}&text=${encodeURIComponent(text)}`)}>
      📨 Надіслати {name} посилання на бот
    </Button>
  );
}

function StaffStatus({ s, botLink, onWelcomeAgain }: { s: StaffRow; botLink: string | null; onWelcomeAgain: () => void }) {
  if (!s.isActive) return <p className="text-sm text-hint">⛔ вимкнено</p>;
  if (s.linked) return <p className="text-sm text-hint">✅ увійшов{s.lastLoginAt ? ` ${formatDateTime(s.lastLoginAt)}` : ""}</p>;
  if (s.welcomePending) {
    return (
      <div className="space-y-2">
        <p className="text-sm">
          ⏳ Чекаємо, поки <b>@{s.telegramUsername}</b> відкриє адмін-бот і натисне «Старт» — тоді бот надішле привітання з посадою, логіном і паролем.
        </p>
        <ShareBotLink botLink={botLink} name={s.name} />
      </div>
    );
  }
  if (s.welcomeSentAt) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-hint">✉️ Привітання з логіном і паролем надіслано {formatDateTime(s.welcomeSentAt)}, ще не увійшов.</p>
        <Button variant="secondary" block onClick={onWelcomeAgain}>🔁 Надіслати привітання знову</Button>
      </div>
    );
  }
  // Added before the welcome existed (a password was handed out by hand) and a username is known now (D-097).
  if (s.telegramUsername) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-hint">ще не входив</p>
        <Button variant="secondary" block onClick={onWelcomeAgain}>📨 Надіслати привітання з логіном і паролем</Button>
      </div>
    );
  }
  return <p className="text-sm text-hint">ще не входив{s.isSelf ? "" : " — додайте Telegram-юзернейм («✏️ Змінити дані»), щоб бот надіслав привітання"}</p>;
}

function StaffEditor({ s, onSaved, onCancel }: { s: StaffRow; onSaved: (welcomeSent: boolean) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<ProfileDraft>(() => draftOf(s));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof ProfileDraft, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const save = async () => {
    const problem = profileProblem(draft);
    if (problem) return setError(problem);
    const before = profilePayload(draftOf(s));
    const after = profilePayload(draft);
    const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => before[k as keyof typeof before] !== v));
    if (Object.keys(changed).length === 0) return onCancel();
    setBusy(true);
    setError(null);
    try {
      const res = await api.patch<{ welcomeSent?: boolean }>(`/api/admin/staff/${s.id}`, changed);
      haptic("success");
      onSaved(res.welcomeSent === true);
    } catch (e) {
      setError(apiError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 border-t border-line pt-3">
      <ProfileFields draft={draft} set={set} />
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="secondary" disabled={busy} onClick={onCancel}>Скасувати</Button>
        <Button loading={busy} onClick={save}>Зберегти</Button>
      </div>
    </div>
  );
}

function PrivateDetails({ s }: { s: StaffRow }) {
  const rows: Array<[string, string | null]> = [["Телефон", s.phone], ["Адреса", s.homeAddress], ["Прописка", s.registrationAddress], ["Нотатки", s.notes]];
  const filled = rows.filter(([, v]) => v);
  if (filled.length === 0) return null;
  return (
    <div className="rounded-2xl bg-bg px-3 py-2 text-sm">
      {filled.map(([label, value]) => (
        <p key={label} className="whitespace-pre-line"><span className="text-hint">{label}:</span> {label === "Телефон" ? <a className="text-accent" href={`tel:${value}`}>{value}</a> : value}</p>
      ))}
    </div>
  );
}

export function TeamBody() {
  const query = useFetch<{ staff: StaffRow[]; botLink: string | null }>("/api/admin/staff");
  const [draft, setDraft] = useState<ProfileDraft>(EMPTY_PROFILE);
  const [role, setRole] = useState("STAFF");
  const [creds, setCreds] = useState<{ login: string; password: string } | null>(null);
  const [welcome, setWelcome] = useState<{ name: string; username: string; sent: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const set = (k: keyof ProfileDraft, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const create = async () => {
    const problem = profileProblem(draft);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    setWelcome(null);
    try {
      const res = await api.post<{ login: string; password: string | null; telegramUsername: string | null; welcomeSent?: boolean }>("/api/admin/staff", {
        ...profilePayload(draft), role: role === "OWNER" ? "OWNER" : "STAFF", permissions: role === "FIN" ? ["finance"] : [],
      });
      if (res.password) setCreds({ login: res.login, password: res.password });
      else if (res.telegramUsername) setWelcome({ name: draft.name.trim(), username: res.telegramUsername, sent: res.welcomeSent === true });
      haptic("success");
      setDraft(EMPTY_PROFILE);
      query.reload();
    } catch (e) {
      setError(apiError(e));
    } finally {
      setBusy(false);
    }
  };
  const [done, setDone] = useState<string | null>(null);
  const staffAction = async (s: StaffRow, action: "reset" | "deactivate" | "delete" | "welcome") => {
    const q = {
      reset: s.welcomePending
        ? `Показати пароль для ${s.name} вам? Тоді бот не надішле його в привітанні — передасте самі.`
        : `Видати ${s.name} новий пароль? Старий перестане діяти.`,
      deactivate: `Вимкнути доступ для ${s.name}? Потім його можна повернути кнопкою «Новий пароль».`,
      delete: `Видалити ${s.name} з команди назавжди? Доступ зникне одразу, логін звільниться. Історія замовлень і дій збережеться. Повернути можна лише новим обліковим записом.`,
      welcome: `Надіслати ${s.name} привітання з логіном і новим паролем? Старий пароль перестане діяти.`,
    }[action];
    if (!(await confirmDialog(q))) return;
    setError(null);
    setDone(null);
    try {
      const res = await api.post<{ login?: string; password?: string; welcomeSent?: boolean }>(`/api/admin/staff/${s.id}`, { action });
      if (res.login && res.password) setCreds({ login: res.login, password: res.password });
      if (action === "delete") setDone(`${s.name} видалено з команди.`);
      if (action === "welcome") {
        setDone(res.welcomeSent
          ? `✅ Нове привітання з логіном і паролем уже надіслано @${s.telegramUsername} в адмін-бот.`
          : `Готово: щойно @${s.telegramUsername} напише адмін-боту, він отримає нове привітання з логіном і паролем.`);
      }
      haptic("success");
      query.reload();
    } catch (e) {
      setError(apiError(e));
    }
  };
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data) return <Skeleton className="h-40" />;
  const botLink = query.data.botLink;
  return (
    <div className="space-y-4">
      {creds && <Credentials {...creds} onClose={() => setCreds(null)} />}
      {welcome && (
        <Card className="space-y-2 ring-2 ring-accent">
          <p className="font-semibold">✅ {welcome.name} — у команді</p>
          {welcome.sent ? (
            <p className="text-sm">
              Привітання з посадою, логіном і паролем <b>уже надіслано</b> @{welcome.username} в адмін-бот. Він вводить їх там — і може працювати.
            </p>
          ) : (
            <>
              <p className="text-sm">
                Щойно <b>@{welcome.username}</b> відкриє адмін-бот і натисне «Старт», бот надішле привітання з посадою, логіном і паролем.
                Telegram не дозволяє боту написати першим тому, хто бот ще не відкривав, — надішліть людині посилання на бот:
              </p>
              <ShareBotLink botLink={botLink} name={welcome.name} />
            </>
          )}
          <Button variant="ghost" block onClick={() => setWelcome(null)}>Готово</Button>
        </Card>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {done && <Notice tone="ok">{done}</Notice>}
      <ul className="space-y-3">
        {query.data.staff.map((s) => (
          <li key={s.id}>
            <Card className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold">{s.name}{s.isSelf ? " (ви)" : ""}</p>
                <Badge tone={s.role === "OWNER" ? "accent" : "neutral"}>{roleLabel(s.role, s.permissions)}</Badge>
              </div>
              {s.position && <p className="text-sm">💼 {s.position}</p>}
              <p className="text-sm text-hint">
                {[s.telegramUsername && `@${s.telegramUsername}`, s.login && `логін: ${s.login}`].filter(Boolean).join(" · ")}
              </p>
              <StaffStatus s={s} botLink={botLink} onWelcomeAgain={() => staffAction(s, "welcome")} />
              <PrivateDetails s={s} />
              {editing === s.id ? (
                <StaffEditor
                  s={s}
                  onCancel={() => setEditing(null)}
                  onSaved={(welcomeSent) => {
                    setEditing(null);
                    if (welcomeSent) setDone(`✅ Привітання з логіном і паролем надіслано @${s.telegramUsername ?? ""} в адмін-бот.`);
                    query.reload();
                  }}
                />
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="secondary" className={cx(s.isSelf && "col-span-2")} onClick={() => setEditing(s.id)}>✏️ Змінити дані</Button>
                  {!s.isSelf && <Button variant="secondary" onClick={() => staffAction(s, "reset")}>{s.welcomePending ? "Пароль — мені" : "Новий пароль"}</Button>}
                  {!s.isSelf && s.isActive && <Button variant="danger" className="col-span-2" onClick={() => staffAction(s, "deactivate")}>Вимкнути</Button>}
                  {s.canDelete && (
                    <Button variant="danger" className="col-span-2 border border-danger/40 bg-transparent" onClick={() => staffAction(s, "delete")}>🗑 Видалити з команди</Button>
                  )}
                </div>
              )}
            </Card>
          </li>
        ))}
      </ul>
      <Section title="Додати до команди">
        <Card className="space-y-3">
          <ProfileFields draft={draft} set={set} />
          <div className="flex flex-wrap gap-2">
            {[["STAFF", "Працівник"], ["FIN", "Працівник · фінанси"], ["OWNER", "Власник"]].map(([v, l]) => (
              <Chip key={v} active={role === v} onClick={() => setRole(v!)}>{l}</Chip>
            ))}
          </div>
          <p className="text-xs text-hint">
            Працівник: замовлення, видача, повернення, огляд, прийом оплат. «Фінанси»: ще повернення й утримання завдатків, суми.
            Власник: усе, включно з каталогом, налаштуваннями й командою.
          </p>
          <p className="text-xs text-hint">
            З юзернеймом: бот сам надішле людині привітання з посадою, логіном і паролем — одразу, якщо вона вже відкривала
            адмін-бот, або щойно натисне в ньому «Старт». Без юзернейма — логін і пароль покажемо вам один раз, передасте самі.
          </p>
          <Button block loading={busy} disabled={draft.name.trim().length < 2} onClick={create}>Створити</Button>
        </Card>
      </Section>
    </div>
  );
}

// ───────────────────────────── Settings ─────────────────────────────

type Settings = {
  rental: { dayMode: string | null; minRentalHours: number | null; overduePenalty: null | { mode: "FIXED_PER_DAY"; amountPerDay: number } | { mode: "DAY_PRICE_PERCENT"; percent: number } };
  buffers: { beforeHours: number | null; afterHours: number | null };
  novaPoshta: {
    enabled: boolean; outboundTransitDays: number | null; returnTransitDays: number | null;
    senderName: string | null; senderPhone: string | null; senderCity: string | null; senderWarehouse: string | null; payer: "RECIPIENT" | "SENDER" | null;
    /** Nova Poshta API (D-078). */
    codMethod: "MONEY_TRANSFER" | "PAYMENT_CONTROL" | null; senderCityRef: string | null; senderWarehouseRef: string | null;
    apiCheckedAt: string | null; apiCheckError: string | null;
  };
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
      {me.staff.position && <Row label="Посада" value={me.staff.position} />}
      {me.staff.login && <Row label="Логін" value={me.staff.login} />}
      <p className="text-xs text-hint">
        {me.staff.role === "OWNER"
          ? "Повний доступ: замовлення, гроші, каталог, налаштування, команда."
          : me.can.finance
            ? "Доступ: замовлення, видача/повернення, оплати й завдатки."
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
  const query = useFetch<{ settings: Settings; integrations?: { cardPayments: boolean; novaPoshta?: NpStatus } }>("/api/admin/settings");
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
      <SettingsForm key={JSON.stringify(query.data.settings)} initial={query.data.settings} npStatus={query.data.integrations?.novaPoshta ?? "NO_KEY"} reload={query.reload} />
      <TermsEditor />
    </>
  );
}

const TERMS: Array<[string, string]> = [["terms.rental", "Оренда"], ["terms.return", "Повернення"], ["terms.deposit", "Завдаток"], ["terms.delivery", "Доставка"]];

/** «Умови для клієнтів» (D-081): the four texts customers see on the «Умови» tab of the catalog. */
function TermsEditor() {
  const query = useFetch<{ texts: Record<string, string | null> }>("/api/admin/texts");
  if (query.error) return <ErrorState onRetry={query.reload} />;
  if (!query.data) return <Skeleton className="h-40" />;
  return <TermsForm key={JSON.stringify(query.data.texts)} texts={query.data.texts} reload={query.reload} />;
}

function TermsForm({ texts, reload }: { texts: Record<string, string | null>; reload: () => void }) {
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(TERMS.map(([k]) => [k, texts[k] ?? ""])));
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = TERMS.filter(([k]) => v[k]!.trim() && v[k]!.trim() !== (texts[k] ?? "").trim());
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      for (const [key] of changed) await api.put("/api/admin/texts", { key, value: v[key]!.trim() });
      haptic("success");
      setMsg({ tone: "ok", text: "Умови збережено — клієнти бачать їх у вкладці «Умови»." });
      reload();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: apiError(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Умови для клієнтів">
      <Card className="space-y-3">
        <p className="text-sm text-hint">Що клієнти бачать у вкладці «Умови» каталогу. Ціни й завдатки — у картках костюмів, тут їх не дублюйте.</p>
        {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
        {TERMS.map(([key, label]) => (
          <Field key={key} label={label}>
            <TextArea rows={6} value={v[key]} onChange={(e) => setV((x) => ({ ...x, [key]: e.target.value }))} placeholder="Ще не заповнено — клієнти бачать «Власник ще не опублікував ці умови»." />
          </Field>
        ))}
        <Button block loading={busy} disabled={changed.length === 0} onClick={save}>Зберегти умови</Button>
      </Card>
    </Section>
  );
}

function SettingsForm({ initial: s, npStatus, reload }: { initial: Settings; npStatus: NpStatus; reload: () => void }) {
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
    npSenderName: s.novaPoshta.senderName ?? "",
    npSenderPhone: s.novaPoshta.senderPhone ?? "",
    npSenderCity: s.novaPoshta.senderCity ?? "",
    npSenderWarehouse: s.novaPoshta.senderWarehouse ?? "",
    npPayer: s.novaPoshta.payer ?? "",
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
          <p className="flex items-center px-1 pt-1 font-semibold">
            Відправник для ТТН
            <InfoTip title="Відправник для ТТН">
              <p>Ці дані підставляються в кожну ТТН замовлення з доставкою (картка замовлення → «ТТН Нової Пошти»): хто відправляє, телефон і відділення, з якого ви відправляєте посилки.</p>
              <p>На це ж відділення клієнти повертають костюми після оренди.</p>
              <p>Після підключення ключа API Нової Пошти відправник візьметься з вашого кабінету НП, а місто й відділення ви оберете зі списку НП у блоці «Підключення API» нижче.</p>
            </InfoTip>
          </p>
          <Field label="ПІБ або назва ФОП"><TextInput value={v.npSenderName} onChange={(e) => set("npSenderName", e.target.value)} placeholder="Прізвище Імʼя По батькові" /></Field>
          <Field label="Телефон відправника" error={v.npSenderPhone.trim() && !normalizeUaPhone(v.npSenderPhone) ? "Номер у форматі +380…" : undefined}>
            <TextInput type="tel" inputMode="tel" value={v.npSenderPhone} onChange={(e) => set("npSenderPhone", e.target.value)} placeholder="+380 67 123 45 67" />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Місто"><TextInput value={v.npSenderCity} onChange={(e) => set("npSenderCity", e.target.value)} /></Field>
            <Field label="Відділення"><TextInput value={v.npSenderWarehouse} onChange={(e) => set("npSenderWarehouse", e.target.value)} placeholder="№ або адреса" /></Field>
          </div>
          <p className="px-1 text-sm font-medium text-hint">Хто платить за доставку</p>
          <div className="flex flex-wrap gap-2">
            {[["RECIPIENT", "Отримувач"], ["SENDER", "Відправник (ви)"]].map(([k, l]) => (
              <Chip key={k} active={v.npPayer === k} onClick={() => set("npPayer", v.npPayer === k ? "" : k!)}>{l}</Chip>
            ))}
          </div>
          <Button
            variant="secondary"
            block
            disabled={Boolean(v.npSenderPhone.trim()) && !normalizeUaPhone(v.npSenderPhone)}
            onClick={() =>
              save({
                novaPoshta: {
                  enabled: v.npEnabled, outboundTransitDays: num(v.npOut), returnTransitDays: num(v.npBack),
                  senderName: v.npSenderName.trim() || null,
                  senderPhone: v.npSenderPhone.trim() ? normalizeUaPhone(v.npSenderPhone) : null,
                  senderCity: v.npSenderCity.trim() || null,
                  senderWarehouse: v.npSenderWarehouse.trim() || null,
                  payer: v.npPayer || null,
                },
              })
            }
          >
            Зберегти Нову Пошту
          </Button>
        </Card>
        <NpConnectionBlock status={npStatus} np={s.novaPoshta} onChanged={reload} />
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
