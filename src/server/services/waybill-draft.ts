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
    /** Where it came from; FORM = typed in the TTN card (D-074). */
    declaredFrom: "DEPOSIT" | "SALE" | "FORM";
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
  /** Fields typed in the TTN card instead of taken from the order and the settings (D-074). */
  edited: { description: boolean; declaredValue: boolean; payer: boolean; sendDate: boolean };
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
    waybillDescription?: string | null; waybillDeclaredValue?: number | null; waybillPayer?: "RECIPIENT" | "SENDER" | null; waybillSendDate?: Date | null;
    waybills: Array<{ direction: string; number: string }>;
  } | null;
};

/**
 * What the TTN card holds when nobody typed anything (D-069): the description from the number of costumes,
 * the deposit (rental) or the price (purchase) as declared value, the owner's payer, the send date from the
 * days in transit. The TTN card form stores only what differs from these (D-074).
 */
export function waybillDefaults(
  b: Pick<DraftBooking, "kind" | "startDate" | "depositAmount" | "saleAmount"> & { items: Array<{ quantity: number }> },
  np: BusinessSettings["novaPoshta"],
) {
  const pieces = b.items.reduce((n, i) => n + i.quantity, 0);
  const declared = b.kind === "SALE" ? b.saleAmount : b.depositAmount;
  return {
    description: pieces > 1 ? "Карнавальні костюми" : "Карнавальний костюм",
    declaredValue: declared > 0 ? declared : null,
    payer: np.payer,
    sendDate: np.outboundTransitDays === null ? null : addDays(localDate(b.startDate), -np.outboundTransitDays),
  };
}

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
  const def = waybillDefaults(b, np);
  // What staff typed in the TTN card wins over the defaults (D-074).
  const edited = {
    description: Boolean(d?.waybillDescription),
    declaredValue: d?.waybillDeclaredValue != null,
    payer: Boolean(d?.waybillPayer),
    sendDate: Boolean(d?.waybillSendDate),
  };
  const draft: WaybillDraft = {
    kind: b.kind,
    sendDate: d?.waybillSendDate ? localDate(d.waybillSendDate) : def.sendDate,
    sender,
    recipient,
    parcel: {
      description: d?.waybillDescription || def.description,
      pieces,
      contents: b.items.map((i) => ({
        name: nameOf(i.product.name), size: i.variant.sizeLabel, quantity: i.quantity, units: i.units.map((u) => u.unit.inventoryNumber),
      })),
      declaredValue: d?.waybillDeclaredValue ?? def.declaredValue,
      declaredFrom: edited.declaredValue ? "FORM" : sale ? "SALE" : "DEPOSIT",
      weightG: d?.parcelWeightG ?? null,
      seats: d?.parcelSeats ?? null,
    },
    payer: d?.waybillPayer ?? def.payer,
    edited,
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
