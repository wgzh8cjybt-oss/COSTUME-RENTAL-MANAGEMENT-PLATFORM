import type { BookingStatus } from "@/generated/prisma/enums";
import { dbDateToLocal, formatDate, formatDateTime } from "@/lib/dates";
import { formatUAH } from "@/lib/money";
import { dobyUk } from "@/lib/plural";
import { manualPricesOf } from "@/server/services/booking/changes";
import { prepaymentDue } from "@/server/services/ledger";
import { miniAppUrl } from "@/bots/client/render";
import { translate, type MessageKey } from "@/i18n/dictionaries";
import type { Actor } from "@/server/auth/actor";
import { hasPermission, Permission } from "@/server/auth/permissions";
import { escapeHtml, type InlineButton, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import type { AdminBooking } from "@/server/services/admin-queries";
import { canTransition, handoverTarget, isControlledTransition, OUT_WITH_CUSTOMER, PRE_HANDOVER, PREPARED } from "@/server/services/booking/status";

/** Booking card and action buttons for the admin bot (SPEC §15). Every button maps to a service call. */

const uk = (key: string) => translate("uk", key as MessageKey);

/** Short codes keep callback_data under Telegram's 64-byte limit. */
export const STATUS_CODES = {
  AWP: "AWAITING_PAYMENT",
  RSV: "RESERVED",
  PRE: "PREPARING",
  RDY: "READY_TO_SHIP",
  SHP: "SHIPPED_TO_CUSTOMER",
  DLV: "DELIVERED_TO_CUSTOMER",
  ACT: "RENTAL_ACTIVE",
  REX: "RETURN_EXPECTED",
  RSH: "RETURN_SHIPPED",
  RET: "RETURNED",
  /** Purchases only (D-066): handed over / delivered — the sale is complete. */
  CMP: "COMPLETED",
} as const satisfies Record<string, BookingStatus>;

const STATUS_BUTTON: Record<string, string> = {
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

/** A purchase: the pickup time or the day the parcel arrives (D-066). */
export function handover(b: { pickupAt: Date | null; startDate: Date; deliveryMethod?: string }): string {
  if (b.pickupAt) return formatDateTime(b.pickupAt);
  // A purchase without a chosen time (D-090): staff agree it with the customer, together with the address.
  if (b.deliveryMethod === "PICKUP") return "час не обрано — узгодьте з клієнтом";
  return formatDate(dbDateToLocal(b.startDate));
}

function statusButton(s: BookingStatus, b: { kind: string; deliveryMethod: string }): string {
  if (s === "COMPLETED") return b.deliveryMethod === "PICKUP" ? "🤝 Видано покупцю" : "📬 Доставлено покупцю";
  return STATUS_BUTTON[s]!;
}

export function period(b: { pickupAt: Date | null; returnAt: Date | null; startDate: Date; endDate: Date }): string {
  return b.pickupAt && b.returnAt
    ? `${formatDateTime(b.pickupAt)} – ${formatDateTime(b.returnAt)}`
    : `${formatDate(dbDateToLocal(b.startDate))} – ${formatDate(dbDateToLocal(b.endDate))}`;
}

export function bookingLine(b: {
  number: string; kind?: string; contactName: string; status: string; pickupAt: Date | null; returnAt: Date | null; startDate: Date; endDate: Date;
  deliveryMethod?: string;
}): string {
  if (b.kind === "SALE") {
    return `🛍 <b>${escapeHtml(b.number)}</b> · ${escapeHtml(b.contactName)}\nкупівля, отримання ${handover(b)} · ${uk(`status.${b.status}`)}`;
  }
  return `<b>${escapeHtml(b.number)}</b> · ${escapeHtml(b.contactName)}\n${period(b)} · ${uk(`status.${b.status}`)}`;
}

export function renderCard({ booking: b, balances, canSeeFinance, linked }: AdminBooking): string {
  const lines: string[] = [];
  const sale = b.kind === "SALE";
  lines.push(`${sale ? "🛍 Купівля " : ""}<b>${escapeHtml(b.number)}</b> · ${uk(`status.${b.status}`)}`);
  const username = b.customer.username ? ` (@${escapeHtml(b.customer.username)})` : "";
  lines.push(`👤 ${escapeHtml(b.contactName)} · ${escapeHtml(b.contactPhone)}${username}`);
  if (sale) lines.push(`🗓 Отримання: ${handover(b)}`);
  else lines.push(`🗓 ${period(b)} (${b.billableDays} ${dobyUk(b.billableDays)})`);
  for (const other of linked) {
    lines.push(`🔗 Разом із ${other.kind === "SALE" ? "купівлею" : "орендою"} <b>${escapeHtml(other.number)}</b> — видати разом`);
  }
  if (b.deliveryMethod === "PICKUP") {
    lines.push(b.delivery?.pickupAddress
      ? `📦 Самовивіз: ${escapeHtml(b.delivery.pickupAddress)}`
      : "📦 Самовивіз — ⚠️ адресу ще не надіслано: панель → замовлення → «📍 Надіслати адресу видачі»");
  } else {
    const d = b.delivery;
    lines.push(`📦 Нова Пошта: ${escapeHtml([d?.city, d?.warehouse].filter(Boolean).join(", "))}`);
    lines.push(`   Отримувач: ${escapeHtml([d?.recipientName, d?.recipientPhone].filter(Boolean).join(", "))}`);
    const out = d?.waybills.find((w) => w.direction === "OUTBOUND");
    const back = d?.waybills.find((w) => w.direction === "RETURN");
    if (sale && out) lines.push(`🧾 ТТН: <code>${out.number}</code>`);
    else if (out || back) lines.push(`🧾 ТТН: ${out ? `<code>${out.number}</code>` : "—"} · повернення: ${back ? `<code>${back.number}</code>` : "—"}`);
  }
  for (const item of b.items) {
    const name = escapeHtml((item.product.name as { uk?: string })?.uk ?? item.product.sku);
    const units = item.units.map((u) => u.unit.inventoryNumber).join(", ");
    const money = sale ? formatUAH(item.saleAmount) : `завдаток ${formatUAH(item.depositAmount)}`;
    lines.push(`🎭 ${name} · ${escapeHtml(item.variant.sizeLabel)} × ${item.quantity}${units ? ` — ${escapeHtml(units)}` : ""} · ${money}`);
  }
  if (sale) lines.push(`💰 Купівля ${formatUAH(b.saleAmount)} · Разом ${formatUAH(b.totalDue)}`);
  else lines.push(`💰 Оренда ${formatUAH(b.rentAmount)} · Завдаток ${formatUAH(b.depositAmount)} · Разом ${formatUAH(b.totalDue)}`);
  if (b.prepaymentAmount > 0) {
    const due = prepaymentDue(b.prepaymentAmount, balances);
    lines.push(`💰 Передоплата ${formatUAH(b.prepaymentAmount)} · ${due > 0 ? `очікуємо ${formatUAH(due)}` : "отримано ✅"}`);
  }
  const manual = manualPricesOf(b.pricingSnapshot);
  if (manual) lines.push(`✏️ Ціни змінено вручну: ${escapeHtml(manual.reason)}`);
  lines.push(sale ? `💳 ${uk(`payment.${b.paymentStatus}`)}` : `💳 ${uk(`payment.${b.paymentStatus}`)} · 🔒 ${uk(`deposit.${b.depositStatus}`)}`);
  if (canSeeFinance) {
    lines.push(sale
      ? `   Сплачено: ${formatUAH(balances.netPaid)} з ${formatUAH(balances.charged)}`
      : `   Сплачено: ${formatUAH(balances.netPaid)} з ${formatUAH(balances.charged)} · завдаток на руках: ${formatUAH(balances.depositHeld)}`);
  }
  if (b.holdExpiresAt && b.paymentStatus === "UNPAID") lines.push(`⏳ Без оплати скасується ${formatDateTime(b.holdExpiresAt)}`);
  if (b.comment) lines.push(`💬 ${escapeHtml(b.comment)}`);
  if (b.customer.botBlockedAt) lines.push("⚠️ Клієнт заблокував бота — сповіщення не доходять");
  if (b.cancelReason) lines.push(`Причина скасування: ${escapeHtml(b.cancelReason)}`);
  return lines.join("\n");
}

export function cardButtons({ booking: b, balances }: AdminBooking, actor: Actor): ReplyMarkup {
  const rows: InlineButton[][] = [];
  const id = b.id;
  const status = b.status;
  const sale = b.kind === "SALE";
  const transitions = Object.entries(STATUS_CODES)
    // Rentals complete after the inspection, never by a plain button; «Видано» / «Відправлено» — with the check (D-092).
    .filter(([, s]) => s !== status && (sale || s !== "COMPLETED") && canTransition(status, s, b.deliveryMethod, b.kind) && !isControlledTransition(b, s))
    .map(([code, s]) => ({ text: statusButton(s, b), callback_data: `st:${code}:${id}` }));
  for (let i = 0; i < transitions.length; i += 2) rows.push(transitions.slice(i, i + 2));
  // The check is in the panel: numbers from the tags, the TTN and the recipient from the label (D-092).
  const checkUrl = handoverTarget(b) ? miniAppUrl(`/admin/orders/${id}`) : null;
  if (checkUrl) rows.push([{ text: b.deliveryMethod === "NOVA_POSHTA" ? "🔒 Відправити з перевіркою" : "🔒 Видати з перевіркою", web_app: { url: checkUrl } }]);

  if (status === "RETURNED" || status === "INSPECTION") rows.push([{ text: "🔍 Огляд після повернення", callback_data: `a:insp:${id}` }]);

  const pre = PRE_HANDOVER.includes(status);
  const prepared = PREPARED.includes(status);
  const out = OUT_WITH_CUSTOMER.includes(status);
  const edit: InlineButton[] = [];
  // A purchase has no dates and its items are not edited (cancel and order again).
  if (!sale && (pre || prepared || out)) edit.push({ text: out ? "🗓 Змінити кінець" : "🗓 Змінити дати", callback_data: `a:dates:${id}` });
  if (!sale && pre) edit.push({ text: "🧺 Склад", callback_data: `a:items:${id}` });
  if (pre || prepared) edit.push({ text: "🔁 Екземпляр", callback_data: `a:reas:${id}` });
  if (edit.length) rows.push(edit);

  const logistics: InlineButton[] = [];
  const open = status !== "COMPLETED" && status !== "CANCELLED";
  // The TTN card in the panel (D-074): the customer's checkout data is already in it; check, fill, copy.
  const ttnCard = miniAppUrl(`/admin/orders/${id}/ttn`);
  if (open && b.deliveryMethod === "NOVA_POSHTA" && ttnCard) logistics.push({ text: "📦 Картка ТТН", web_app: { url: ttnCard } });
  if (open && b.deliveryMethod === "NOVA_POSHTA") logistics.push({ text: "🧾 Додати ТТН", callback_data: `a:ttn:${id}` });
  if (open && b.deliveryMethod === "PICKUP") logistics.push({ text: "📍 Адреса видачі", callback_data: `a:addr:${id}` });
  if (logistics.length) rows.push(logistics);

  if (hasPermission(actor, Permission.PAYMENTS_RECORD) && status !== "CANCELLED") {
    rows.push(sale
      ? [{ text: "💵 Оплата", callback_data: `a:pay:${id}` }]
      : [{ text: "💵 Оплата", callback_data: `a:pay:${id}` }, { text: "🔒 Завдаток отримано", callback_data: `a:dep:${id}` }]);
  }
  if (hasPermission(actor, Permission.FINANCE) && balances.depositHeld > 0) {
    rows.push([
      { text: "💸 Повернути завдаток", callback_data: `a:depr:${id}` },
      { text: "✋ Утримати", callback_data: `a:depw:${id}` },
    ]);
  }
  // Prices of the order are changed in the panel (Mini App): the button opens this order there (D-062).
  const panelOrder = miniAppUrl(`/admin/orders/${id}`);
  if (open && panelOrder && hasPermission(actor, Permission.FINANCE)) rows.push([{ text: "✏️ Змінити ціни", web_app: { url: panelOrder } }]);
  if (canTransition(status, "CANCELLED", b.deliveryMethod, b.kind)) {
    rows.push([{ text: sale ? "❌ Скасувати замовлення" : "❌ Скасувати бронювання", callback_data: `a:cncl:${id}` }]);
  }
  rows.push([{ text: "🔄 Оновити", callback_data: `bk:${id}` }]);
  return { inline_keyboard: rows };
}
