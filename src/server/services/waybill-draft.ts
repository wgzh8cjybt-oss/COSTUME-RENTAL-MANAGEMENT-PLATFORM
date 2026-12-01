import { addDays, type LocalDate } from "@/lib/dates";
import type { NovaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";
import type { BusinessSettings } from "./settings";

/**
 * Everything a Nova Poshta waybill (ТТН) needs, gathered from the order and the owner's settings
 * (D-069). The panel shows it as a preview and lets staff copy each value into the Nova Poshta app
 * or business account; when the API key and documentation arrive, the same draft is what
 * NovaPoshtaService will send — after the person confirms it (SPEC §12: preview → confirm → create).
 * Only facts are filled in: what is unknown stays null and is listed in `missing`.
 */
export type WaybillParty = { name: string | null; phone: string | null; city: string | null; warehouse: string | null };

export type WaybillField =
  | "sender.name" | "sender.phone" | "sender.city" | "sender.warehouse"
  | "recipient.name" | "recipient.phone" | "recipient.city" | "recipient.warehouse"
  | "payer" | "declaredValue" | "sendDate" | "parcel.weight" | "parcel.seats";

export type WaybillDraft = {
  kind: "RENTAL" | "SALE";
  /** Planned day the parcel leaves: the rental start (or purchase handover) minus days in transit. */
  sendDate: LocalDate | null;
  sender: WaybillParty;
  recipient: WaybillParty;
  parcel: {
    /** Short text for the «Опис відправлення» field. */
    description: string;
    pieces: number;
    /** What goes into the box, with unit numbers — for the person who packs it. */
    contents: Array<{ name: string; size: string; quantity: number; units: string[] }>;
    /** Declared value in kopecks: the deposit of a rental (what the costumes are worth to us), the price of a purchase. */
    declaredValue: number | null;
    declaredFrom: "DEPOSIT" | "SALE";
    /** Typed by whoever packs the parcel (D-072); null until then. */
    weightG: number | null;
    seats: number | null;
  };
  payer: "RECIPIENT" | "SENDER" | null;
  /** Still unpaid by the customer (kopecks): check before sending. */
  unpaid: { charge: number; deposit: number };
  /** A rental comes back: the customer sends it from their branch to ours by this day. */
  returnTrip: { sendBy: LocalDate; from: WaybillParty; to: WaybillParty } | null;
  waybills: { outbound: string | null; return: string | null };
  missing: WaybillField[];
  api: NovaPoshtaApiStatus;
};

type DraftBooking = {
  kind: "RENTAL" | "SALE";
  startDate: Date;
  endDate: Date;
  contactName: string;
  contactPhone: string;
  depositAmount: number;
  saleAmount: number;
  items: Array<{
    quantity: number;
    product: { name: unknown };
    variant: { sizeLabel: string };
    units: Array<{ unit: { inventoryNumber: string } }>;
  }>;
  delivery: {
    recipientName: string | null; recipientPhone: string | null; city: string | null; warehouse: string | null;
    parcelWeightG?: number | null; parcelSeats?: number | null;
    waybills: Array<{ direction: string; number: string }>;
  } | null;
};

const localDate = (d: Date): LocalDate => d.toISOString().slice(0, 10);
const nameOf = (name: unknown) => (name && typeof name === "object" ? ((name as { uk?: string }).uk ?? "") : String(name ?? ""));

export function buildWaybillDraft(
  b: DraftBooking,
  np: BusinessSettings["novaPoshta"],
  balances: { charged: number; netPaid: number; depositReceived: number },
  api: NovaPoshtaApiStatus,
): WaybillDraft {
  const d = b.delivery;
  const sender: WaybillParty = { name: np.senderName, phone: np.senderPhone, city: np.senderCity, warehouse: np.senderWarehouse };
  const recipient: WaybillParty = {
    name: d?.recipientName ?? null,
    phone: d?.recipientPhone ?? null,
    city: d?.city ?? null,
    warehouse: d?.warehouse ?? null,
  };
  const pieces = b.items.reduce((n, i) => n + i.quantity, 0);
  const sale = b.kind === "SALE";
  const declaredValue = sale ? b.saleAmount : b.depositAmount;
  const sendDate = np.outboundTransitDays === null ? null : addDays(localDate(b.startDate), -np.outboundTransitDays);
  const draft: WaybillDraft = {
    kind: b.kind,
    sendDate,
    sender,
    recipient,
    parcel: {
      description: pieces > 1 ? "Карнавальні костюми" : "Карнавальний костюм",
      pieces,
      contents: b.items.map((i) => ({
        name: nameOf(i.product.name), size: i.variant.sizeLabel, quantity: i.quantity, units: i.units.map((u) => u.unit.inventoryNumber),
      })),
      declaredValue: declaredValue > 0 ? declaredValue : null,
      declaredFrom: sale ? "SALE" : "DEPOSIT",
      weightG: d?.parcelWeightG ?? null,
      seats: d?.parcelSeats ?? null,
    },
    payer: np.payer,
    unpaid: {
      charge: Math.max(0, balances.charged - balances.netPaid),
      deposit: sale ? 0 : Math.max(0, b.depositAmount - balances.depositReceived),
    },
    returnTrip: sale ? null : { sendBy: localDate(b.endDate), from: recipient, to: sender },
    waybills: {
      outbound: d?.waybills.find((w) => w.direction === "OUTBOUND")?.number ?? null,
      return: d?.waybills.find((w) => w.direction === "RETURN")?.number ?? null,
    },
    missing: [],
    api,
  };
  const missing: WaybillField[] = [];
  for (const [who, party] of [["sender", sender], ["recipient", recipient]] as const) {
    for (const key of ["name", "phone", "city", "warehouse"] as const) if (!party[key]) missing.push(`${who}.${key}`);
  }
  if (!draft.payer) missing.push("payer");
  if (draft.parcel.declaredValue === null) missing.push("declaredValue");
  if (!draft.sendDate) missing.push("sendDate");
  if (draft.parcel.weightG === null) missing.push("parcel.weight");
  if (draft.parcel.seats === null) missing.push("parcel.seats");
  draft.missing = missing;
  return draft;
}
