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
  /**
   * Cash on delivery (D-078): kopecks typed in the TTN card (null = none), the way it is collected (the
   * owner's setting; null = not chosen, so it does not go into the waybill) and what the customer still owes.
   */
  cod: { amount: number | null; method: "MONEY_TRANSFER" | "PAYMENT_CONTROL" | null; suggested: number };
  /** What creating through the API still lacks (D-078): the city / branch from the Nova Poshta list, a full name. */
  apiMissing: Array<"recipient.cityRef" | "recipient.warehouseRef" | "recipient.fullName">;
  /** The recipient city / branch references picked from the Nova Poshta list (null = typed by hand). */
  refs: { city: string | null; warehouse: string | null };
  /** This order's waybills with what Nova Poshta says about them (D-078). */
  docs: { outbound: WaybillDoc | null; return: WaybillDoc | null };
};

export type WaybillDoc = {
  id: string;
  number: string;
  source: "MANUAL" | "API";
  /** Nova Poshta status code and text, as the tracking last said. */
  tracking: { code: string | null; status: string; at: string | null } | null;
  /** Delivery cost Nova Poshta calculated (kopecks) and the expected delivery date. */
  costOnSite: number | null;
  estimatedDeliveryDate: LocalDate | null;
  /** Made through the API and not handed in yet: can be cancelled here. */
  canCancel: boolean;
};

type DraftWaybill = {
  direction: string; number: string; id?: string; source?: "MANUAL" | "API"; ref?: string | null;
  trackingStatus?: string | null; trackingCode?: string | null; trackedAt?: Date | null;
  costOnSite?: number | null; estimatedDeliveryDate?: Date | null;
};

/** What a waybill draft needs from an order (D-069/D-074/D-078): the same select everywhere. */
export const WAYBILL_DRAFT_SELECT = {
  id: true, number: true, kind: true, status: true, customerId: true, contactName: true, contactPhone: true, startDate: true, endDate: true,
  depositAmount: true, saleAmount: true,
  items: {
    where: { isActive: true },
    select: {
      quantity: true, product: { select: { name: true } }, variant: { select: { sizeLabel: true } },
      units: { where: { isActive: true }, select: { unit: { select: { inventoryNumber: true } } } },
    },
  },
  delivery: { include: { waybills: { where: { isActive: true } } } },
} as const;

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
    codAmount?: number | null; cityRef?: string | null; warehouseRef?: string | null;
    waybills: DraftWaybill[];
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
    cod: {
      amount: d?.codAmount ?? null,
      method: np.codMethod ?? null,
      suggested: Math.max(0, balances.charged - balances.netPaid) + (sale ? 0 : Math.max(0, b.depositAmount - balances.depositReceived)),
    },
    apiMissing: [
      ...(d?.cityRef ? [] : (["recipient.cityRef"] as const)),
      ...(d?.warehouseRef ? [] : (["recipient.warehouseRef"] as const)),
      ...(recipient.name && splitFullName(recipient.name) ? [] : (["recipient.fullName"] as const)),
    ],
    refs: { city: d?.cityRef ?? null, warehouse: d?.warehouseRef ?? null },
    docs: {
      outbound: waybillDoc(d?.waybills.find((w) => w.direction === "OUTBOUND")),
      return: waybillDoc(d?.waybills.find((w) => w.direction === "RETURN")),
    },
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

/** «Прізвище Ім'я [По батькові]» → the parts Nova Poshta asks for (D-078); null when there are fewer than two words. */
export function splitFullName(full: string): { lastName: string; firstName: string; middleName: string } | null {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  return { lastName: parts[0]!, firstName: parts[1]!, middleName: parts.slice(2).join(" ") };
}

/** Nova Poshta status codes after which a waybill is in their hands and cannot be cancelled here. */
const CREATED_ONLY = new Set(["1"]);

function waybillDoc(w: DraftWaybill | undefined): WaybillDoc | null {
  if (!w) return null;
  const source = w.source ?? "MANUAL";
  const code = w.trackingCode ?? null;
  return {
    id: w.id ?? "",
    number: w.number,
    source,
    tracking: w.trackingStatus || code ? { code, status: w.trackingStatus ?? "", at: w.trackedAt ? w.trackedAt.toISOString() : null } : null,
    costOnSite: w.costOnSite ?? null,
    estimatedDeliveryDate: w.estimatedDeliveryDate ? localDate(w.estimatedDeliveryDate) : null,
    canCancel: source === "API" && Boolean(w.ref) && (code === null || CREATED_ONLY.has(code)),
  };
}
