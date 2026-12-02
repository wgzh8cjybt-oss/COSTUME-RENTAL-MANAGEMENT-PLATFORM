import type { Locale } from "@/generated/prisma/enums";
import { dbDateToLocal, formatDate, formatDateTime } from "@/lib/dates";
import { formatUAH } from "@/lib/money";
import { translate, type MessageKey } from "@/i18n/dictionaries";
import type { Db } from "@/server/db/tx";
import { escapeHtml, type InlineButton, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import { getSettings } from "@/server/services/settings";
import { BOT_TEXTS, fill, NOTIFICATION_TEXTS, SALE_TEXT_OF, type BotTextKey, type ClientNotificationKey } from "./messages";

/** Mini App URL for web_app buttons; Telegram requires HTTPS, otherwise buttons are omitted. */
export function miniAppUrl(path = "/"): string | null {
  const base = process.env.APP_BASE_URL;
  if (!base || !base.startsWith("https://")) return null;
  return `${base.replace(/\/$/, "")}${path}`;
}

/**
 * A catalog photo as a JPEG Telegram can always show (D-073): processed photos are WebP with a transparent
 * background, so the media route flattens them onto the light catalog background. Needs a public https app.
 */
export function telegramPhotoUrl(storageKey: string): string | null {
  const base = process.env.APP_BASE_URL;
  if (!base || !base.startsWith("https://")) return null;
  return `${base.replace(/\/$/, "")}/api/media/tg/${storageKey.split("/").map(encodeURIComponent).join("/")}.jpg`;
}

/** Main menu under the greeting and other answers. */
export async function mainMenu(db: Db, locale: Locale): Promise<ReplyMarkup> {
  const rows: InlineButton[][] = [];
  const catalog = miniAppUrl("/");
  if (catalog) rows.push([{ text: await botText(db, "btnCatalog", locale), web_app: { url: catalog } }]);
  rows.push([
    { text: await botText(db, "btnNew", locale), callback_data: "new" },
    { text: await botText(db, "btnRentals", locale), callback_data: "rentals" },
  ]);
  rows.push([
    { text: await botText(db, "btnSupport", locale), callback_data: "support" },
    { text: await botText(db, "btnProfile", locale), callback_data: "profile" },
  ]);
  const terms = miniAppUrl("/terms");
  if (terms) rows.push([{ text: await botText(db, "btnTerms", locale), web_app: { url: terms } }]);
  return { inline_keyboard: rows };
}

async function override(db: Db, key: string, locale: Locale): Promise<string | null> {
  const rows = await db.textEntry.findMany({ where: { key, locale: { in: [locale, "uk"] } } });
  return rows.find((r) => r.locale === locale)?.value ?? rows.find((r) => r.locale === "uk")?.value ?? null;
}

export async function botText(db: Db, key: BotTextKey, locale: Locale): Promise<string> {
  return (await override(db, `bot.${key}`, locale)) ?? BOT_TEXTS[key][locale] ?? BOT_TEXTS[key].uk;
}

export function isClientNotification(key: string): key is ClientNotificationKey {
  return key in NOTIFICATION_TEXTS;
}

/** Broadcast (stage 6C): the owner's text as plain text, catalog button, always an «unsubscribe» button. */
async function renderBroadcast(db: Db, broadcastId: string | null, locale: Locale) {
  if (!broadcastId) return null;
  const b = await db.broadcast.findUnique({ where: { id: broadcastId } });
  if (!b) return null;
  const rows: InlineButton[][] = [];
  const catalog = b.withCatalogButton ? miniAppUrl("/") : null;
  if (catalog) rows.push([{ text: await botText(db, "btnCatalog", locale), web_app: { url: catalog } }]);
  rows.push([{ text: await botText(db, "btnUnsubscribe", locale), callback_data: "unsub" }]);
  return { text: escapeHtml(b.text), replyMarkup: { inline_keyboard: rows } };
}

/** Builds the Telegram message for a queued customer notification from the CURRENT booking data. */
export async function renderClientNotification(
  db: Db,
  n: { templateKey: string; payload: unknown; bookingId: string | null; locale: Locale; broadcastId?: string | null },
): Promise<{ text: string; replyMarkup?: ReplyMarkup } | null> {
  if (n.templateKey === "broadcast") return renderBroadcast(db, n.broadcastId ?? null, n.locale);
  if (!isClientNotification(n.templateKey)) return null;
  const locale = n.locale;
  const booking = n.bookingId
    ? await db.booking.findUnique({
        where: { id: n.bookingId },
        include: { delivery: { include: { waybills: { where: { isActive: true } } } } },
      })
    : null;
  // A purchase gets the purchase wording of the same event (D-066).
  const key: ClientNotificationKey = (booking?.kind === "SALE" ? SALE_TEXT_OF[n.templateKey] : undefined) ?? n.templateKey;
  const template =
    (await override(db, `notification.${key}`, locale)) ??
    NOTIFICATION_TEXTS[key][locale] ??
    NOTIFICATION_TEXTS[key].uk;
  const settings = await getSettings(db);
  const payload = (n.payload ?? {}) as Record<string, unknown>;
  const vars: Record<string, string | undefined> = {
    brand: escapeHtml(settings.brand.name),
    number: typeof payload.number === "string" ? escapeHtml(payload.number) : undefined,
    amount: typeof payload.amount === "number" ? formatUAH(payload.amount) : undefined,
    address: typeof payload.address === "string" ? escapeHtml(payload.address) : undefined,
    text: typeof payload.text === "string" ? escapeHtml(payload.text) : undefined,
    reason: typeof payload.reason === "string" ? escapeHtml(payload.reason) : undefined,
  };

  if (booking) {
    const pickup = booking.deliveryMethod === "PICKUP";
    vars.number = escapeHtml(booking.number);
    vars.period = pickup && booking.pickupAt && booking.returnAt
      ? `${formatDateTime(booking.pickupAt)} – ${formatDateTime(booking.returnAt)}`
      : `${formatDate(dbDateToLocal(booking.startDate))} – ${formatDate(dbDateToLocal(booking.endDate))}`;
    vars.method = await botText(db, pickup ? "methodPickup" : "methodNovaPoshta", locale);
    vars.rent = formatUAH(booking.rentAmount);
    vars.deposit = formatUAH(booking.depositAmount);
    vars.total = formatUAH(booking.totalDue);
    vars.prepayment = formatUAH(booking.prepaymentAmount);
    vars.prepaymentLine = booking.prepaymentAmount > 0 ? fill(await botText(db, "prepaymentLine", locale), vars) : "";
    vars.payment = translate(locale, `payment.${booking.paymentStatus}` as MessageKey).toLowerCase();
    vars.address ??= booking.delivery?.pickupAddress ? escapeHtml(booking.delivery.pickupAddress) : "";
    vars.ttn = escapeHtml(booking.delivery?.waybills.find((w) => w.direction === "OUTBOUND")?.number ?? "");
    vars.ttnBack = escapeHtml(booking.delivery?.waybills.find((w) => w.direction === "RETURN")?.number ?? "");
    // Nova Poshta: the parcel must be sent back during the end date.
    vars.deadline = pickup && booking.returnAt ? formatDateTime(booking.returnAt) : formatDate(dbDateToLocal(booking.endDate));
    if (booking.holdExpiresAt && booking.paymentStatus === "UNPAID") {
      vars.holdUntil = formatDateTime(booking.holdExpiresAt);
      vars.holdLine = fill(await botText(db, "holdLine", locale), vars);
    }
    // Pickup without an address yet: it comes later from staff (D-084).
    const address = booking.delivery?.pickupAddress;
    vars.addressLine = pickup ? (address ? `\n📍 ${escapeHtml(address)}` : `\n${await botText(db, "addressLater", locale)}`) : "";
    vars.returnHow = fill(await botText(db, pickup ? (address || vars.address ? "returnPickup" : "returnPickupLater") : "returnNovaPoshta", locale), vars);
    // Purchase: when it is handed over (pickup time) or when the parcel arrives (D-066).
    // A purchase picked up without a chosen time (D-090): the time is agreed with the customer, no made-up date.
    vars.handover = pickup
      ? booking.pickupAt ? formatDateTime(booking.pickupAt) : await botText(db, "handoverAgreed", locale)
      : formatDate(dbDateToLocal(booking.startDate));
    vars.sale = formatUAH(booking.saleAmount);
  }

  const details = booking ? miniAppUrl(`/rentals/${booking.id}`) : null;
  return {
    text: fill(template, vars),
    replyMarkup: details
      ? { inline_keyboard: [[{ text: await botText(db, "btnDetails", locale), web_app: { url: details } }]] }
      : undefined,
  };
}
