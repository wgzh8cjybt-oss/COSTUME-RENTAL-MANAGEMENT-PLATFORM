import { escapeHtml, formatDate, formatUah } from "./format";

/** Ukrainian labels for statuses. Admin-facing and other languages are added alongside, never inline in handlers. */
export const RENTAL_STATUS_LABELS: Record<string, string> = {
  NEW_REQUEST: "Нова заявка",
  RESERVED: "Заброньовано",
  AWAITING_PAYMENT: "Очікує оплати",
  PREPARING: "Готуємо до видачі",
  READY_TO_SHIP: "Готово до відправки",
  SHIPPED_TO_CUSTOMER: "Відправлено вам",
  DELIVERED_TO_CUSTOMER: "Доставлено",
  RENTAL_ACTIVE: "Оренда триває",
  RETURN_EXPECTED: "Очікуємо повернення",
  RETURN_SHIPPED: "Повернення відправлено",
  RETURNED: "Повернено",
  INSPECTION: "Перевірка стану",
  COMPLETED: "Завершено",
  OVERDUE: "Прострочено",
  CANCELLED: "Скасовано",
};

export const PAYMENT_STATUS_LABELS: Record<string, string> = {
  UNPAID: "Не оплачено",
  PARTIALLY_PAID: "Оплачено частково",
  PAID: "Оплачено",
  REFUNDED: "Кошти повернено",
};

export const DEPOSIT_STATUS_LABELS: Record<string, string> = {
  NOT_PAID: "Заставу не внесено",
  PAID: "Заставу внесено",
  PARTIALLY_REFUNDED: "Заставу повернено частково",
  REFUNDED: "Заставу повернено",
  WITHHELD: "Заставу утримано",
};

export const DELIVERY_LABELS: Record<string, string> = {
  NOVA_POSHTA: "Нова пошта",
  PICKUP: "Самовивіз",
};

/**
 * Default texts. An admin can override any key through business_settings "client_messages".
 * Placeholders look like {{number}}; values are HTML-escaped when rendered, templates are trusted.
 */
export const DEFAULT_TEMPLATES: Record<string, string> = {
  "client.welcome":
    "Вітаємо в <b>Costume Rental</b>! 🎭\nПрокат костюмів для свят і подій: надувні, новорічні, карнавальні та інші.\nЯкщо костюм вільний на ваші дати, бронь підтверджується автоматично.",
  "client.catalog_unavailable": "Каталог у застосунку ще підключається. Поки що тут можна переглянути свої оренди та умови.",
  "client.help":
    "Що я вмію:\n/start — головне меню\n/rentals — мої оренди\n/terms — умови оренди та повернення\n/help — ця підказка",
  "client.fallback": "Не зрозумів повідомлення. Скористайтеся кнопками меню нижче.",
  "client.rentals_empty": "У вас поки немає оренд. Оберіть костюм у каталозі, і бронь з’явиться тут.",
  "client.rentals_header": "<b>Ваші оренди</b>\nОберіть оренду, щоб побачити подробиці:",
  "client.rental_not_found": "Оренду не знайдено.",
  "client.terms_missing": "Умови оренди ще не заповнені адміністратором.",
  "client.rental_details":
    "<b>Оренда {{number}}</b>\nСтатус: {{status}}\nДати: {{pickupDate}} – {{returnDate}}\nОтримання: {{delivery}}\n\n{{items}}\n\nОренда: {{rentTotal}}\nЗастава: {{deposit}} ({{depositStatus}})\nОплата: {{paymentStatus}}",

  "notify.rental.reserved":
    "✅ <b>Бронь {{number}} підтверджено</b>\nДати: {{pickupDate}} – {{returnDate}}\n{{items}}\n\nОренда: {{rentTotal}}\nЗастава: {{deposit}}\nСтатус оплати: {{paymentStatus}}",
  "notify.rental.cancelled": "❌ <b>Бронь {{number}} скасовано</b>\n{{reason}}",
  "notify.rental.dates_changed": "📅 <b>Змінено дати оренди {{number}}</b>\nНові дати: {{pickupDate}} – {{returnDate}}",
  "notify.rental.items_changed": "🧾 <b>Змінено склад замовлення {{number}}</b>\n{{items}}",
  "notify.payment.awaiting": "💳 <b>Очікуємо оплату за {{number}}</b>\nСума: {{amount}}",
  "notify.payment.confirmed": "✅ <b>Оплату за {{number}} підтверджено</b>\nСума: {{amount}}",
  "notify.deposit.received": "💰 <b>Заставу за {{number}} отримано</b>\nСума: {{amount}}",
  "notify.delivery.shipped": "📦 <b>Костюм за {{number}} відправлено</b>\nТТН: {{ttn}}",
  "notify.delivery.delivered": "🎉 <b>Костюм за {{number}} доставлено</b>",
  "notify.return.reminder": "⏰ <b>Скоро повернення за {{number}}</b>\nВерніть костюм до {{returnDate}}.",
  "notify.return.expected": "📮 <b>Очікуємо повернення за {{number}}</b>",
  "notify.return.received": "✅ <b>Костюм за {{number}} отримано назад</b>\nМи перевіримо його стан.",
  "notify.deposit.refunded": "💰 <b>Заставу за {{number}} повернено</b>\nСума: {{amount}}",
  "notify.rental.overdue": "⚠️ <b>Оренда {{number}} прострочена</b>\nБудь ласка, поверніть костюм якнайшвидше.",
};

export type TemplateVars = Record<string, string | number | null | undefined>;

/** Replaces {{name}} with the HTML-escaped value; unknown or empty values become an empty string. */
export function renderTemplate(template: string, vars: TemplateVars): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key: string) => escapeHtml(String(vars[key] ?? "")));
}

export interface ItemLine {
  name: string;
  size?: string | null;
  quantity: number;
}

export function formatItemLines(items: ItemLine[]): string {
  return items.map((i) => `• ${i.name}${i.size ? ` (${i.size})` : ""} × ${i.quantity}`).join("\n");
}

/**
 * Turns an outbox payload into template variables: amounts ("xxxMinor") become money, "xxxDate" becomes DD.MM.YYYY,
 * statuses become Ukrainian labels, "items" becomes a bullet list.
 */
export function buildNotificationVars(payload: Record<string, unknown>): TemplateVars {
  const vars: TemplateVars = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined) continue;
    if (key.endsWith("Minor") && typeof value === "number") vars[key.slice(0, -5)] = formatUah(value);
    else if (key.endsWith("Date") && typeof value === "string") vars[key] = formatDate(value);
    else if (key === "status") vars[key] = RENTAL_STATUS_LABELS[String(value)] ?? String(value);
    else if (key === "paymentStatus") vars[key] = PAYMENT_STATUS_LABELS[String(value)] ?? String(value);
    else if (key === "depositStatus") vars[key] = DEPOSIT_STATUS_LABELS[String(value)] ?? String(value);
    else if (key === "items" && Array.isArray(value)) vars[key] = formatItemLines(value as ItemLine[]);
    else if (typeof value === "string" || typeof value === "number") vars[key] = value;
  }
  return vars;
}
