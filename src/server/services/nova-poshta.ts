import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getPrisma } from "@/server/db/client";
import { withTransaction } from "@/server/db/tx";
import { actorId, type Actor } from "@/server/auth/actor";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { addDays, kyivDateOf, localDateToDb, type LocalDate } from "@/lib/dates";
import {
  createRecipient, deleteInternetDocument, findDocumentByClientNumber, getSenderAccount, getWarehouses, saveInternetDocument,
  searchCities, trackDocuments, type NpCreated,
} from "@/server/integrations/nova-poshta/api";
import { NovaPoshtaError, novaPoshtaKey, npPrintPdf } from "@/server/integrations/nova-poshta/client";
import { novaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";
import { audit } from "./audit";
import { lockBooking } from "./ledger";
import { notifyCustomer, Template } from "./notifications";
import { getSettings, saveNovaPoshtaRefs, updateSettings, type BusinessSettings } from "./settings";
import { buildWaybillDraft, splitFullName, WAYBILL_DRAFT_SELECT, type WaybillDraft } from "./waybill-draft";

/**
 * Nova Poshta through the API (SPEC §12, D-078): the directory of cities and branches, the sender check, the
 * waybill (TTN) to the customer — with cash on delivery — and the return waybill, cancelling, printing and
 * tracking. Prepared by the commonly known API format (owner 01.12.2026: «Делай по известному формату»):
 * nothing runs without `NOVA_POSHTA_API_KEY`, and the first real key is where it is checked. A person always
 * confirms a waybill; the order's status is still changed by a person.
 */

type Np = BusinessSettings["novaPoshta"];

/** «2026-12-05» → «05.12.2026», the date format of Nova Poshta. */
export const npDate = (d: LocalDate) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
/** «+380671234567» → «380671234567». */
export const npPhone = (phone: string) => phone.replace(/\D/g, "");
const uah = (kopecks: number) => String(Math.ceil(kopecks / 100));
const kg = (grams: number) => String(Math.max(0.1, Math.round(grams / 100) / 10));
const fromNpDate = (d: string | null): Date | null => {
  const m = d?.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? localDateToDb(`${m[3]}-${m[2]}-${m[1]}`) : null;
};

function npError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof NovaPoshtaError) {
    return new DomainError("NP_ERROR", error.message, { retryable: error.retryable, codes: error.codes });
  }
  return new DomainError("NP_ERROR", "Nova Poshta request failed", { retryable: true });
}

// ───────────────────────────── Connection and directory ─────────────────────────────

/**
 * «Перевірити ключ» in the settings: who the key belongs to. Stores the sender (counterparty) and its contact
 * person — the one with the owner's phone, else the first — and the time of the check, or Nova Poshta's answer.
 */
export async function checkNovaPoshtaKey(actor: Actor, opts: { now?: Date } = {}) {
  await authorize(actor, Permission.SETTINGS_MANAGE, "np.check");
  if (!novaPoshtaKey()) throw new DomainError("NOT_CONFIGURED", "Nova Poshta API key is not set (NOVA_POSHTA_API_KEY)");
  const settings = await getSettings();
  try {
    const account = await getSenderAccount();
    const phone = settings.novaPoshta.senderPhone ? npPhone(settings.novaPoshta.senderPhone) : null;
    const contact = account.contacts.find((c) => phone && npPhone(c.phones).includes(phone.slice(-9))) ?? account.contacts[0];
    if (!contact) throw new NovaPoshtaError("The Nova Poshta account has no contact person", false);
    await updateSettings(actor, {
      novaPoshta: {
        senderCounterpartyRef: account.counterparty.ref, senderContactRef: contact.ref,
        apiCheckedAt: (opts.now ?? new Date()).toISOString(), apiCheckError: null,
      },
    });
    return { sender: account.counterparty.name, contact: contact.name, contacts: account.contacts.length };
  } catch (error) {
    if (error instanceof NovaPoshtaError) {
      await updateSettings(actor, { novaPoshta: { apiCheckedAt: null, apiCheckError: error.message.slice(0, 500) } });
    }
    throw npError(error);
  }
}

const searchInput = z.object({ query: z.string().trim().min(1).max(60) });

/** Cities of the Nova Poshta directory, for the TTN card and the sender settings. */
export async function findNovaPoshtaCities(actor: Actor, raw: z.input<typeof searchInput>) {
  const { query } = parseInput(searchInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "np.cities");
  try {
    return await searchCities(query);
  } catch (error) {
    throw npError(error);
  }
}

const warehousesInput = z.object({ cityRef: z.string().trim().min(8).max(64), query: z.string().trim().max(60).default("") });

/** Branches and parcel lockers of a city. */
export async function findNovaPoshtaWarehouses(actor: Actor, raw: z.input<typeof warehousesInput>) {
  const input = parseInput(warehousesInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "np.warehouses");
  try {
    return await getWarehouses(input.cityRef, input.query);
  } catch (error) {
    throw npError(error);
  }
}

export const senderPointInput = z.object({
  city: z.string().trim().min(2).max(80),
  cityRef: z.string().trim().min(8).max(64),
  warehouse: z.string().trim().min(1).max(160),
  warehouseRef: z.string().trim().min(8).max(64),
});

/** The sender city and branch chosen from the Nova Poshta list (the text stays what the list says). */
export async function setNovaPoshtaSenderPoint(actor: Actor, raw: z.input<typeof senderPointInput>) {
  const input = parseInput(senderPointInput, raw);
  const settings = await updateSettings(actor, {
    novaPoshta: { senderCity: input.city, senderCityRef: input.cityRef, senderWarehouse: input.warehouse, senderWarehouseRef: input.warehouseRef },
  });
  return { status: novaPoshtaApiStatus(settings.novaPoshta) };
}

// ───────────────────────────── The waybill document ─────────────────────────────

type DocInput = {
  direction: "OUTBOUND" | "RETURN";
  /** Put into the waybill («внутрішній номер»): how we find it again after a failure. */
  clientNumber: string;
  draft: WaybillDraft;
  delivery: { cityRef: string; warehouseRef: string; recipientPhone: string; codAmount: number | null };
  np: Np;
  /** The customer in Nova Poshta (outbound) or the owner as a recipient (return). */
  recipient: { counterpartyRef: string; contactRef: string; phone: string };
  today: LocalDate;
};

/**
 * InternetDocument.save properties (D-078), by the commonly known format: a parcel from branch to branch.
 * Outbound: from the owner's branch to the customer's, the payer as set, cash on delivery if typed and the
 * way is chosen. Return: from the customer's branch to the owner's — the owner's account sends it (the
 * customer only hands it in), the same side pays as on the way there. TODO(D-078): check on the real key.
 */
export function internetDocumentProps(i: DocInput): Record<string, unknown> {
  const { draft: d, np } = i;
  const back = i.direction === "RETURN";
  const planned = back ? (d.returnTrip?.sendBy ?? i.today) : (d.sendDate ?? i.today);
  // The customer pays (RECIPIENT) → on the way back they pay at hand-in (the sender side of the return).
  const payer = back ? (d.payer === "SENDER" ? "Recipient" : "Sender") : d.payer === "SENDER" ? "Sender" : "Recipient";
  const props: Record<string, unknown> = {
    PayerType: payer,
    PaymentMethod: "Cash",
    DateTime: npDate(planned > i.today ? planned : i.today),
    CargoType: "Parcel",
    ServiceType: "WarehouseWarehouse",
    Weight: kg(d.parcel.weightG!),
    SeatsAmount: String(d.parcel.seats!),
    Description: d.parcel.description,
    Cost: uah(d.parcel.declaredValue!),
    InfoRegClientBarcodes: i.clientNumber,
    Sender: np.senderCounterpartyRef,
    ContactSender: np.senderContactRef,
    CitySender: back ? i.delivery.cityRef : np.senderCityRef,
    SenderAddress: back ? i.delivery.warehouseRef : np.senderWarehouseRef,
    SendersPhone: back ? npPhone(i.delivery.recipientPhone) : npPhone(np.senderPhone!),
    Recipient: i.recipient.counterpartyRef,
    ContactRecipient: i.recipient.contactRef,
    CityRecipient: back ? np.senderCityRef : i.delivery.cityRef,
    RecipientAddress: back ? np.senderWarehouseRef : i.delivery.warehouseRef,
    RecipientsPhone: npPhone(i.recipient.phone),
  };
  if (!back && i.delivery.codAmount && np.codMethod === "MONEY_TRANSFER") {
    props.BackwardDeliveryData = [{ PayerType: "Recipient", CargoType: "Money", RedeliveryString: uah(i.delivery.codAmount) }];
  }
  if (!back && i.delivery.codAmount && np.codMethod === "PAYMENT_CONTROL") {
    props.AfterpaymentOnGoodsCost = uah(i.delivery.codAmount);
  }
  return props;
}

export const npCreateInput = z.object({
  bookingId: z.uuid(),
  direction: z.enum(["OUTBOUND", "RETURN"]),
  /** One per «Підтвердити» press: the same press twice gives the same waybill. */
  idempotencyKey: z.string().min(8).max(100),
});

/** How long one creation may take before another attempt is allowed (it then looks the waybill up first). */
export const NP_LEASE_MS = 2 * 60_000;

/**
 * Creates the waybill through the API after the person confirmed the preview (D-078). Never twice: the same
 * press returns the same waybill; while one request runs the order is leased; after a timeout or a crash
 * the next attempt first looks for a waybill with this order's number in Nova Poshta and keeps that one.
 * Nova Poshta's refusals come back as they are, and nothing is saved for them.
 */
export async function createWaybillViaApi(actor: Actor, raw: z.input<typeof npCreateInput>, opts: { now?: Date } = {}) {
  const input = parseInput(npCreateInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.np_create");
  const now = opts.now ?? new Date();
  const settings = await getSettings();
  const np = settings.novaPoshta;
  const status = novaPoshtaApiStatus(np);
  if (status !== "READY") throw new DomainError("NOT_CONFIGURED", "Nova Poshta is not connected", { status });
  const db = getPrisma();
  const again = await db.novaPoshtaWaybill.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (again) return { waybillId: again.id, number: again.number, created: false };

  const lease = await withTransaction(async (tx) => {
    const booking = await lockBooking(tx, input.bookingId);
    if (booking.status === "CANCELLED" || booking.status === "COMPLETED") throw new DomainError("CONFLICT", "The order is closed");
    const delivery = await tx.delivery.findUnique({ where: { bookingId: input.bookingId }, include: { waybills: { where: { isActive: true } } } });
    if (!delivery) throw new DomainError("NOT_FOUND", "Delivery not found");
    if (delivery.method !== "NOVA_POSHTA") throw new DomainError("NOT_ALLOWED_FOR_METHOD", "Pickup orders do not use waybills");
    const kind = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { kind: true } });
    if (input.direction === "RETURN" && kind.kind === "SALE") throw new DomainError("CONFLICT", "A purchase does not come back");
    if (delivery.waybills.some((w) => w.direction === input.direction)) {
      throw new DomainError("CONFLICT", "This order already has this waybill", { reason: "exists" });
    }
    if (delivery.waybillLeaseAt && now.getTime() - delivery.waybillLeaseAt.getTime() < NP_LEASE_MS) {
      throw new DomainError("CONFLICT", "The waybill is being created right now", { reason: "in_progress" });
    }
    await tx.delivery.update({ where: { id: delivery.id }, data: { waybillLeaseAt: now } });
    // A lease left from before: that attempt may have created the waybill — look it up first.
    return { deliveryId: delivery.id, uncertain: delivery.waybillLeaseAt !== null };
  });

  try {
    const b = await db.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: WAYBILL_DRAFT_SELECT });
    const delivery = b.delivery!;
    const draft = buildWaybillDraft(b, np, { charged: 0, netPaid: 0, depositReceived: 0 }, status);
    const missing = [...draft.missing, ...draft.apiMissing];
    if (missing.length) throw new DomainError("VALIDATION", "The TTN card is not complete", { missing });
    const today = kyivDateOf(now);
    const back = input.direction === "RETURN";
    const clientNumber = back ? `${b.number}-R` : b.number;
    const planned = (back ? draft.returnTrip?.sendBy : draft.sendDate) ?? today;
    const found = lease.uncertain
      ? await findDocumentByClientNumber(clientNumber, npDate(addDays(today, -2)), npDate(addDays(planned > today ? planned : today, 1)))
      : null;
    let made: NpCreated;
    if (found) {
      made = { ...found, costOnSite: null, estimatedDeliveryDate: null };
    } else {
      const recipient = back ? await ownerAsRecipient(np) : await customerAsRecipient(delivery);
      made = await saveInternetDocument(
        internetDocumentProps({
          direction: input.direction, clientNumber, draft, np, recipient, today,
          delivery: { cityRef: delivery.cityRef!, warehouseRef: delivery.warehouseRef!, recipientPhone: delivery.recipientPhone!, codAmount: delivery.codAmount },
        }),
      );
    }
    return await withTransaction(async (tx) => {
      await lockBooking(tx, input.bookingId);
      const waybill = await tx.novaPoshtaWaybill.create({
        data: {
          deliveryId: lease.deliveryId, direction: input.direction, number: made.number, source: "API", ref: made.ref,
          costOnSite: made.costOnSite, estimatedDeliveryDate: fromNpDate(made.estimatedDeliveryDate),
          idempotencyKey: input.idempotencyKey, createdById: actorId(actor),
        },
      });
      await tx.delivery.update({ where: { id: lease.deliveryId }, data: { waybillLeaseAt: null } });
      await audit(tx, actor, "delivery.np_create", { type: "Booking", id: input.bookingId }, {
        direction: input.direction, number: made.number, recovered: Boolean(found),
      });
      if (back && b.customerId) {
        await notifyCustomer(tx, {
          customerId: b.customerId, bookingId: input.bookingId, template: Template.RETURN_WAYBILL, eventKey: waybill.id, payload: { ttnBack: made.number },
        });
      }
      return { waybillId: waybill.id, number: made.number, created: true };
    });
  } catch (error) {
    // A refusal means nothing was made: the order is free again. A timeout may have made it: the next
    // attempt is allowed at once but looks the waybill up first.
    const unsure = error instanceof NovaPoshtaError ? error.retryable : !(error instanceof DomainError);
    await db.delivery.update({
      where: { id: lease.deliveryId },
      data: { waybillLeaseAt: unsure ? new Date(now.getTime() - NP_LEASE_MS) : null },
    });
    await db.auditLog.create({
      data: {
        actorType: actor.type, actorId: actorId(actor), action: "delivery.np_create", entityType: "Booking", entityId: input.bookingId,
        success: false, data: { direction: input.direction, error: error instanceof Error ? error.message.slice(0, 500) : "unknown" },
      },
    });
    throw npError(error);
  }
}

/** The customer as a Nova Poshta recipient: made once per order and kept until the name or phone changes. */
async function customerAsRecipient(delivery: {
  id: string; recipientName: string | null; recipientPhone: string | null; recipientCounterpartyRef: string | null; recipientContactRef: string | null;
}) {
  if (delivery.recipientCounterpartyRef && delivery.recipientContactRef) {
    return { counterpartyRef: delivery.recipientCounterpartyRef, contactRef: delivery.recipientContactRef, phone: delivery.recipientPhone! };
  }
  const name = splitFullName(delivery.recipientName ?? "");
  if (!name || !delivery.recipientPhone) throw new DomainError("VALIDATION", "The recipient needs a surname, a name and a phone", { missing: ["recipient.fullName"] });
  const made = await createRecipient({ ...name, phone: npPhone(delivery.recipientPhone) });
  await getPrisma().delivery.update({
    where: { id: delivery.id },
    data: { recipientCounterpartyRef: made.counterpartyRef, recipientContactRef: made.contactRef },
  });
  return { ...made, phone: delivery.recipientPhone };
}

/** The owner as the recipient of return parcels: made once from the sender name and phone in the settings. */
async function ownerAsRecipient(np: Np) {
  if (!np.senderPhone) throw new DomainError("VALIDATION", "The sender phone is not set", { missing: ["sender.phone"] });
  if (np.returnRecipientCounterpartyRef && np.returnRecipientContactRef) {
    return { counterpartyRef: np.returnRecipientCounterpartyRef, contactRef: np.returnRecipientContactRef, phone: np.senderPhone };
  }
  const name = splitFullName(np.senderName ?? "");
  if (!name) throw new DomainError("VALIDATION", "The sender needs a surname and a name for return parcels", { missing: ["sender.fullName"] });
  const made = await createRecipient({ ...name, phone: npPhone(np.senderPhone) });
  await saveNovaPoshtaRefs({ returnRecipientCounterpartyRef: made.counterpartyRef, returnRecipientContactRef: made.contactRef });
  return { ...made, phone: np.senderPhone };
}

export const npWaybillInput = z.object({ waybillId: z.uuid() });

/** Cancels a waybill made through the API that Nova Poshta has not received yet; it stays in the history. */
export async function cancelWaybillViaApi(actor: Actor, raw: z.input<typeof npWaybillInput>) {
  const { waybillId } = parseInput(npWaybillInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.np_cancel");
  const db = getPrisma();
  const w = await db.novaPoshtaWaybill.findUnique({ where: { id: waybillId }, include: { delivery: { select: { bookingId: true } } } });
  if (!w || !w.isActive) throw new DomainError("NOT_FOUND", "Waybill not found");
  if (w.source !== "API" || !w.ref) throw new DomainError("CONFLICT", "Only waybills made here can be cancelled here", { reason: "manual" });
  if (w.trackingCode && w.trackingCode !== "1") throw new DomainError("CONFLICT", "Nova Poshta already has the parcel", { reason: "handed_in" });
  try {
    await deleteInternetDocument(w.ref);
  } catch (error) {
    throw npError(error);
  }
  await withTransaction(async (tx) => {
    await lockBooking(tx, w.delivery.bookingId);
    await tx.novaPoshtaWaybill.update({ where: { id: w.id }, data: { isActive: false } });
    await audit(tx, actor, "delivery.np_cancel", { type: "Booking", id: w.delivery.bookingId }, { direction: w.direction, number: w.number });
  });
  return { cancelled: true };
}

// ───────────────────────────── Printing ─────────────────────────────

const PRINT_LINK_MS = 10 * 60_000;

function printSecret(): Buffer | null {
  const token = process.env.TELEGRAM_ADMIN_BOT_TOKEN?.trim();
  return token ? createHmac("sha256", token).update("np-print-link").digest() : null;
}

const sign = (secret: Buffer, waybillId: string, exp: number) => createHmac("sha256", secret).update(`${waybillId}.${exp}`).digest("hex");

/**
 * A short-lived link to the printed waybill (PDF): the Mini App opens it in the browser, where no login
 * header can be sent. Signed by the server, valid 10 minutes; the key itself never leaves the server.
 */
export async function npPrintLink(actor: Actor, raw: z.input<typeof npWaybillInput>, opts: { now?: Date } = {}) {
  const { waybillId } = parseInput(npWaybillInput, raw);
  await authorize(actor, Permission.BOOKINGS_MANAGE, "delivery.np_print");
  const secret = printSecret();
  if (!secret || !novaPoshtaKey()) throw new DomainError("NOT_CONFIGURED", "Printing needs the Nova Poshta key");
  const w = await getPrisma().novaPoshtaWaybill.findUnique({ where: { id: waybillId }, select: { id: true, isActive: true } });
  if (!w?.isActive) throw new DomainError("NOT_FOUND", "Waybill not found");
  const exp = (opts.now ?? new Date()).getTime() + PRINT_LINK_MS;
  return { path: `/api/np/print/${w.id}?exp=${exp}&sig=${sign(secret, w.id, exp)}` };
}

/** The PDF for a signed link (see npPrintLink); null when the link is wrong or expired. */
export async function npPrintBySignedLink(waybillId: string, exp: number, sig: string, now = new Date()): Promise<{ number: string; pdf: Uint8Array } | null> {
  const secret = printSecret();
  if (!secret || !Number.isFinite(exp) || exp < now.getTime() || !/^[0-9a-f]{64}$/.test(sig)) return null;
  if (!z.uuid().safeParse(waybillId).success) return null;
  const expected = Buffer.from(sign(secret, waybillId, exp), "hex");
  if (!timingSafeEqual(expected, Buffer.from(sig, "hex"))) return null;
  const w = await getPrisma().novaPoshtaWaybill.findUnique({ where: { id: waybillId }, select: { number: true, isActive: true } });
  if (!w?.isActive) return null;
  try {
    return { number: w.number, pdf: await npPrintPdf(w.number) };
  } catch (error) {
    throw npError(error);
  }
}

// ───────────────────────────── Tracking ─────────────────────────────

/** Nova Poshta codes: the parcel is at the customer's branch / parcel locker. */
const ARRIVED = new Set(["7", "8"]);
const TRACK_EVERY_MS = 30 * 60_000;
/** Orders whose parcels are still on the way somewhere (closed, cancelled and returned ones are not asked about). */
const DONE_WITH_PARCELS = ["CANCELLED", "COMPLETED", "RETURNED", "INSPECTION"] as const;

/**
 * The worker asks Nova Poshta about active waybills of open orders every 30 minutes (D-078): the status is
 * shown in the order, and the customer hears once that the parcel is at their branch. Only with the key.
 */
export async function trackActiveWaybills(opts: { now?: Date } = {}) {
  if (!novaPoshtaKey()) return { checked: 0, arrived: 0 };
  const now = opts.now ?? new Date();
  const db = getPrisma();
  const settings = await getSettings();
  const rows = await db.novaPoshtaWaybill.findMany({
    where: {
      isActive: true,
      OR: [{ trackedAt: null }, { trackedAt: { lt: new Date(now.getTime() - TRACK_EVERY_MS) } }],
      delivery: { booking: { status: { notIn: [...DONE_WITH_PARCELS] } } },
    },
    include: { delivery: { select: { recipientPhone: true, bookingId: true, booking: { select: { customerId: true } } } } },
    orderBy: { trackedAt: { sort: "asc", nulls: "first" } },
    take: 100,
  });
  if (rows.length === 0) return { checked: 0, arrived: 0 };
  const phoneOf = (w: (typeof rows)[number]) =>
    w.direction === "OUTBOUND" ? w.delivery.recipientPhone : settings.novaPoshta.senderPhone;
  let statuses;
  try {
    statuses = await trackDocuments(rows.map((w) => ({ number: w.number, phone: phoneOf(w) ? npPhone(phoneOf(w)!) : null })));
  } catch (error) {
    // Asked again in 30 minutes, not every minute (a wrong key or an outage must not flood Nova Poshta).
    await db.novaPoshtaWaybill.updateMany({ where: { id: { in: rows.map((w) => w.id) } }, data: { trackedAt: now } });
    throw npError(error);
  }
  const byNumber = new Map(statuses.map((s) => [s.number, s]));
  let arrived = 0;
  for (const w of rows) {
    const s = byNumber.get(w.number);
    await withTransaction(async (tx) => {
      await tx.novaPoshtaWaybill.update({
        where: { id: w.id },
        data: { trackedAt: now, ...(s ? { trackingStatus: s.status.slice(0, 300), trackingCode: s.statusCode.slice(0, 10) } : {}) },
      });
      if (s && w.direction === "OUTBOUND" && ARRIVED.has(s.statusCode) && !ARRIVED.has(w.trackingCode ?? "") && w.delivery.booking.customerId) {
        arrived++;
        await notifyCustomer(tx, {
          customerId: w.delivery.booking.customerId, bookingId: w.delivery.bookingId, template: Template.PARCEL_ARRIVED,
          eventKey: `${w.id}:arrived`, payload: {},
        });
      }
    });
  }
  return { checked: rows.length, arrived };
}
