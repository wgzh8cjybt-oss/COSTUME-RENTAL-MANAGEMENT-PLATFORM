"use client";

import { useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { formatDate, formatDateTime, formatMoney } from "@/client/format";
import { haptic } from "@/client/telegram";
import { Badge, Button, Card, Chip, Field, InfoTip, Notice, Row, Sheet, TextInput, cx } from "@/ui/kit";

/**
 * Nova Poshta through the API in the panel (D-078): the city and branch from the Nova Poshta list, the
 * waybill preview and confirmation, the waybill with its status, print and cancel, and the connection in the
 * settings. Everything is done by the server; without the key these parts say so and the TTN is made by hand.
 */

export type NpStatus = "NO_KEY" | "NOT_CHECKED" | "ERROR" | "SENDER_INCOMPLETE" | "READY";
export type NpDoc = {
  id: string; number: string; source: "MANUAL" | "API";
  tracking: { code: string | null; status: string; at: string | null } | null;
  costOnSite: number | null; estimatedDeliveryDate: string | null; canCancel: boolean;
};
export type NpPlace = { city: string; cityRef: string | null; warehouse: string; warehouseRef: string | null };
type City = { ref: string; name: string; area: string | null; warehouses: number | null };
type Warehouse = { ref: string; name: string; number: string | null; kind: "BRANCH" | "POSTOMAT" | "OTHER" };

const errorText = (e: unknown) => (e instanceof ApiError ? e.message : "Не вдалося зв’язатися з сервером");

/** What the panel says about the connection, by status. */
export const NP_STATUS_TEXT: Record<NpStatus, string> = {
  NO_KEY: "Ключ API Нової Пошти ще не додано — ТТН створюєте в застосунку НП і вписуєте номер.",
  NOT_CHECKED: "Ключ API додано — натисніть «Перевірити ключ» у «Налаштуваннях» → «Нова Пошта».",
  ERROR: "Нова Пошта не прийняла ключ — подивіться відповідь у «Налаштуваннях» → «Нова Пошта».",
  SENDER_INCOMPLETE: "Ключ перевірено — оберіть місто й відділення відправки зі списку НП у «Налаштуваннях».",
  READY: "Нову Пошту підключено: ТТН створюється кнопкою з даних картки.",
};

/** Lists the Nova Poshta directory as the person types (a short pause, then one request). */
function useNpSearch<T>(path: string | null, query: string, minLength: number) {
  const key = path && query.trim().length >= minLength ? `${path}${path.includes("?") ? "&" : "?"}q=${encodeURIComponent(query.trim())}` : null;
  const [state, setState] = useState<{ key: string | null; items: T[]; error: string | null }>({ key: null, items: [], error: null });
  useEffect(() => {
    if (!key) return;
    let live = true;
    const t = setTimeout(() => {
      api
        .get<Record<string, T[]>>(key)
        .then((res) => live && setState({ key, items: Object.values(res)[0] ?? [], error: null }))
        .catch((e) => live && setState({ key, items: [], error: errorText(e) }));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key]);
  if (!key) return { items: [] as T[], error: null, loading: false };
  return state.key === key ? { items: state.items, error: state.error, loading: false } : { items: state.items, error: null, loading: true };
}

/**
 * City and branch picked from the Nova Poshta list (D-078): the server needs their references to create a
 * waybill. Typing over a picked value drops its reference.
 */
export function NpPlacePicker({ value, onChange, cityLabel = "Місто", warehouseLabel = "Відділення / поштомат" }: {
  value: NpPlace; onChange: (p: NpPlace) => void; cityLabel?: string; warehouseLabel?: string;
}) {
  const [cityQuery, setCityQuery] = useState("");
  const [whQuery, setWhQuery] = useState("");
  const [whOpen, setWhOpen] = useState(false);
  const cities = useNpSearch<City>("/api/admin/np/cities", cityQuery, 2);
  const warehouses = useNpSearch<Warehouse>(value.cityRef && whOpen ? `/api/admin/np/warehouses?cityRef=${encodeURIComponent(value.cityRef)}` : null, whQuery || " ", 0);
  const picked = (ok: boolean) => (
    <p className={cx("px-1 pt-1 text-xs", ok ? "text-ok" : "text-warn")}>{ok ? "✓ зі списку Нової Пошти" : "оберіть зі списку Нової Пошти"}</p>
  );
  return (
    <div className="space-y-3">
      <Field label={cityLabel}>
        <TextInput
          value={cityQuery || value.city}
          placeholder="Почніть вводити назву"
          onChange={(e) => {
            setCityQuery(e.target.value);
            onChange({ city: e.target.value, cityRef: null, warehouse: value.warehouse, warehouseRef: null });
          }}
        />
        {picked(Boolean(value.cityRef))}
      </Field>
      {cityQuery.trim().length >= 2 && (
        <div className="max-h-56 overflow-y-auto rounded-2xl border border-line">
          {cities.loading && <p className="px-3 py-2 text-sm text-hint">Шукаю…</p>}
          {cities.error && <p className="px-3 py-2 text-sm text-danger">{cities.error}</p>}
          {!cities.loading && !cities.error && cities.items.length === 0 && <p className="px-3 py-2 text-sm text-hint">Нічого не знайдено</p>}
          {cities.items.map((c) => (
            <button
              key={c.ref}
              type="button"
              className="block w-full border-b border-line px-3 py-2 text-left text-[15px] last:border-b-0 active:bg-secondary"
              onClick={() => {
                haptic("light");
                setCityQuery("");
                onChange({ city: c.name, cityRef: c.ref, warehouse: "", warehouseRef: null });
                setWhOpen(true);
              }}
            >
              {c.name}
              {c.warehouses !== null && <span className="ml-1 text-xs text-hint">· відділень {c.warehouses}</span>}
            </button>
          ))}
        </div>
      )}
      <Field label={warehouseLabel}>
        {value.cityRef ? (
          <TextInput
            value={whOpen ? whQuery : value.warehouse}
            placeholder={value.warehouse || "Номер або адреса"}
            onFocus={() => {
              setWhOpen(true);
              setWhQuery("");
            }}
            onChange={(e) => setWhQuery(e.target.value)}
          />
        ) : (
          <TextInput value={value.warehouse} onChange={(e) => onChange({ ...value, warehouse: e.target.value, warehouseRef: null })} placeholder="Спершу оберіть місто зі списку" />
        )}
        {value.cityRef && picked(Boolean(value.warehouseRef))}
      </Field>
      {value.cityRef && whOpen && (
        <div className="max-h-64 overflow-y-auto rounded-2xl border border-line">
          {warehouses.loading && <p className="px-3 py-2 text-sm text-hint">Шукаю…</p>}
          {warehouses.error && <p className="px-3 py-2 text-sm text-danger">{warehouses.error}</p>}
          {!warehouses.loading && !warehouses.error && warehouses.items.length === 0 && <p className="px-3 py-2 text-sm text-hint">Нічого не знайдено</p>}
          {warehouses.items.map((w) => (
            <button
              key={w.ref}
              type="button"
              className="block w-full border-b border-line px-3 py-2 text-left text-[14px] leading-snug last:border-b-0 active:bg-secondary"
              onClick={() => {
                haptic("light");
                setWhOpen(false);
                onChange({ ...value, warehouse: w.name, warehouseRef: w.ref });
              }}
            >
              {w.kind === "POSTOMAT" ? "📮 " : ""}
              {w.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const DIRECTION_TITLE = { OUTBOUND: "ТТН клієнту", RETURN: "ТТН повернення" } as const;

type PreviewLine = [string, string];

/**
 * The preview before a waybill is created (SPEC §12: preview → confirm → create). One press = one waybill:
 * the key of this sheet goes with the request, so pressing again never makes a second one.
 */
export function NpCreateSheet({ direction, lines, busy, onConfirm, onClose }: {
  direction: "OUTBOUND" | "RETURN"; lines: PreviewLine[]; busy: boolean;
  onConfirm: (idempotencyKey: string) => Promise<boolean>; onClose: () => void;
}) {
  const [key] = useState(() => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `np-${Date.now()}-${Math.random()}`));
  return (
    <Sheet
      open
      title={`Створити ${DIRECTION_TITLE[direction]}`}
      onClose={onClose}
      footer={
        <div className="space-y-2 pb-3">
          <Button block loading={busy} onClick={async () => (await onConfirm(key)) && onClose()}>Підтвердити й створити</Button>
          <p className="text-center text-xs text-hint">Нова Пошта створить накладну з цими даними; номер з’явиться в картці.</p>
        </div>
      }
    >
      <div className="space-y-1">
        {lines.map(([label, value]) => <Row key={label} label={label} value={<span className="text-right font-medium">{value}</span>} />)}
      </div>
    </Sheet>
  );
}

/** One waybill with what Nova Poshta says about it, and print / cancel when it was made here. */
export function NpDocBlock({ title, doc, connected, busy, onPrint, onCancel }: {
  title: string; doc: NpDoc; connected: boolean; busy: boolean; onPrint?: () => void; onCancel?: () => void;
}) {
  return (
    <div className="space-y-2 rounded-2xl border border-line p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-semibold uppercase tracking-wide text-hint">{title}</p>
        <Badge tone={doc.source === "API" ? "accent" : "neutral"}>{doc.source === "API" ? "створено тут" : "вписано вручну"}</Badge>
      </div>
      <p className="font-mono text-[17px] font-semibold">{doc.number}</p>
      {doc.tracking && (
        <p className="text-[14px]">
          📍 {doc.tracking.status || `статус ${doc.tracking.code}`}
          {doc.tracking.at && <span className="text-xs text-hint"> · {formatDateTime(doc.tracking.at)}</span>}
        </p>
      )}
      {(doc.costOnSite !== null || doc.estimatedDeliveryDate) && (
        <p className="text-sm text-hint">
          {doc.costOnSite !== null && `Доставка за розрахунком НП: ${formatMoney(doc.costOnSite)}`}
          {doc.costOnSite !== null && doc.estimatedDeliveryDate && " · "}
          {doc.estimatedDeliveryDate && `очікувана дата: ${formatDate(doc.estimatedDeliveryDate)}`}
        </p>
      )}
      {connected && (onPrint || (doc.canCancel && onCancel)) && (
        <div className="grid grid-cols-2 gap-2">
          {onPrint && <Button variant="secondary" disabled={busy} className={cx(!(doc.canCancel && onCancel) && "col-span-2")} onClick={onPrint}>🖨 Друк ТТН</Button>}
          {doc.canCancel && onCancel && <Button variant="secondary" disabled={busy} onClick={onCancel}>Скасувати ТТН</Button>}
        </div>
      )}
    </div>
  );
}

type NpSettings = {
  senderCity: string | null; senderWarehouse: string | null; senderCityRef: string | null; senderWarehouseRef: string | null;
  codMethod: "MONEY_TRANSFER" | "PAYMENT_CONTROL" | null; apiCheckError: string | null; apiCheckedAt: string | null;
};

/**
 * «Нова Пошта» → connection (owner, D-078): the key is checked against the owner's Nova Poshta account, the
 * sender branch is picked from the list, and the way cash on delivery is collected is chosen.
 */
export function NpConnectionBlock({ status, np, onChanged }: { status: NpStatus; np: NpSettings; onChanged: () => void }) {
  const [msg, setMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [place, setPlace] = useState<NpPlace>({ city: np.senderCity ?? "", cityRef: np.senderCityRef, warehouse: np.senderWarehouse ?? "", warehouseRef: np.senderWarehouseRef });
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMsg(null);
    try {
      const text = await fn();
      haptic("success");
      setMsg({ tone: "ok", text });
      onChanged();
    } catch (e) {
      haptic("error");
      setMsg({ tone: "danger", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const keySet = status !== "NO_KEY";
  return (
    <Card className="space-y-3">
      <p className="flex items-center font-semibold">
        Підключення API
        <InfoTip title="Ключ API Нової Пошти">
          <p>Ключ — у бізнес-кабінеті Нової Пошти: «Налаштування» → «Безпека» → «API ключ». Його додають на сервері: Railway → Variables → NOVA_POSHTA_API_KEY. У чат ключ не надсилайте.</p>
          <p>Коли ключ є, натисніть «Перевірити ключ»: сервер знайде у вашому кабінеті відправника й контактну особу. Потім оберіть зі списку НП місто й відділення, звідки відправляєте.</p>
          <p>Після цього в картці ТТН кнопка «Створити ТТН» створює накладну з цих даних — ви перевіряєте й підтверджуєте.</p>
        </InfoTip>
      </p>
      <Notice tone={status === "READY" ? "ok" : status === "ERROR" ? "danger" : "warn"}>
        {status === "ERROR" && np.apiCheckError ? `Нова Пошта відповіла: «${np.apiCheckError}». Перевірте ключ і натисніть «Перевірити ключ» ще раз.` : NP_STATUS_TEXT[status]}
      </Notice>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      {keySet && (
        <Button
          variant="secondary"
          block
          loading={busy}
          onClick={() => run(async () => {
            const res = await api.post<{ account: { sender: string; contact: string } }>("/api/admin/np/check", {});
            return `Ключ працює: відправник «${res.account.sender}», контактна особа «${res.account.contact}».`;
          })}
        >
          Перевірити ключ
        </Button>
      )}
      {keySet && (status === "SENDER_INCOMPLETE" || status === "READY") && (
        <div className="space-y-3 border-t border-line pt-3">
          <p className="font-semibold">Звідки відправляєте (зі списку НП)</p>
          <NpPlacePicker value={place} onChange={setPlace} />
          <Button
            variant="secondary"
            block
            disabled={busy || !place.cityRef || !place.warehouseRef}
            onClick={() => run(async () => {
              await api.post("/api/admin/np/sender", place);
              return "Відділення відправки збережено.";
            })}
          >
            Зберегти відділення відправки
          </Button>
        </div>
      )}
      <div className="space-y-2 border-t border-line pt-3">
        <p className="flex items-center font-semibold">
          Післяплата
          <InfoTip title="Як отримувати післяплату">
            <p><b>Грошовий переказ</b> — клієнт платить на відділенні, Нова Пошта повертає гроші вам (комісію НП зазвичай платить клієнт).</p>
            <p><b>Контроль оплати</b> — гроші надходять на ваш рахунок; потрібен договір з Новою Поштою.</p>
            <p>Суму вказують у картці ТТН кожного замовлення. Поки спосіб не обрано, післяплата в ТТН не потрапляє. Отримані гроші відмічайте в замовленні як оплату.</p>
          </InfoTip>
        </p>
        <div className="flex flex-wrap gap-2">
          {([["MONEY_TRANSFER", "Грошовий переказ"], ["PAYMENT_CONTROL", "Контроль оплати"]] as const).map(([k, label]) => (
            <Chip
              key={k}
              active={np.codMethod === k}
              onClick={() => run(async () => {
                await api.patch("/api/admin/settings", { novaPoshta: { codMethod: np.codMethod === k ? null : k } });
                return np.codMethod === k ? "Післяплату вимкнено." : `Післяплата: ${label.toLowerCase()}.`;
              })}
            >
              {label}
            </Chip>
          ))}
        </div>
      </div>
    </Card>
  );
}
