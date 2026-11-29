import type { Locale } from "@/generated/prisma/enums";

/**
 * Client bot texts (stage 6A). Default copy written by Claude in Ukrainian (owner will polish);
 * Russian is prepared. Every text can be overridden by the owner via TextEntry
 * `bot.<key>` / `notification.<key>` (uk/ru) without code changes.
 * Placeholders: {brand} {number} {period} {method} {rent} {deposit} {total} {payment} {amount}
 * {address} {ttn} {ttnBack} {deadline} {holdUntil} {returnHow} {name}. HTML parse mode.
 */
type Texts = Record<Locale, string>;

export const NOTIFICATION_TEXTS = {
  "booking.confirmed": {
    uk: "✅ Бронювання <b>{number}</b> підтверджено!\n\n🗓 {period}\n📦 {method}\n🎭 Оренда: {rent}\n🔒 Застава: {deposit}\n💳 Разом: <b>{total}</b>\n\nОплата: {payment}.{holdLine}\nУсі деталі — у розділі «Мої оренди».",
    ru: "✅ Бронирование <b>{number}</b> подтверждено!\n\n🗓 {period}\n📦 {method}\n🎭 Аренда: {rent}\n🔒 Залог: {deposit}\n💳 Итого: <b>{total}</b>\n\nОплата: {payment}.{holdLine}\nВсе детали — в разделе «Мои аренды».",
  },
  "booking.cancelled": {
    uk: "Бронювання <b>{number}</b> скасовано. Якщо це помилка — напишіть нам тут.",
    ru: "Бронирование <b>{number}</b> отменено. Если это ошибка — напишите нам здесь.",
  },
  "booking.hold_expired": {
    uk: "⏳ Бронювання <b>{number}</b> скасовано: оплату не отримано вчасно. Костюм знову вільний — можна забронювати ще раз.",
    ru: "⏳ Бронирование <b>{number}</b> отменено: оплата не поступила вовремя. Костюм снова свободен — можно забронировать ещё раз.",
  },
  "booking.dates_changed": {
    uk: "🗓 Дати бронювання <b>{number}</b> змінено: {period}.\nОренда: {rent}, разом: <b>{total}</b>.",
    ru: "🗓 Даты бронирования <b>{number}</b> изменены: {period}.\nАренда: {rent}, итого: <b>{total}</b>.",
  },
  "booking.items_changed": {
    uk: "🧺 Склад бронювання <b>{number}</b> змінено.\nОренда: {rent}, застава: {deposit}, разом: <b>{total}</b>.",
    ru: "🧺 Состав бронирования <b>{number}</b> изменён.\nАренда: {rent}, залог: {deposit}, итого: <b>{total}</b>.",
  },
  "payment.awaited": {
    uk: "💳 Очікуємо оплату за бронювання <b>{number}</b>: <b>{total}</b>.{holdLine}",
    ru: "💳 Ожидаем оплату за бронирование <b>{number}</b>: <b>{total}</b>.{holdLine}",
  },
  "payment.confirmed": {
    uk: "💜 Оплату {amount} за бронювання <b>{number}</b> отримано. Дякуємо!",
    ru: "💜 Оплата {amount} за бронирование <b>{number}</b> получена. Спасибо!",
  },
  "deposit.received": {
    uk: "🔒 Заставу {amount} за бронювання <b>{number}</b> отримано.",
    ru: "🔒 Залог {amount} за бронирование <b>{number}</b> получен.",
  },
  "delivery.shipped": {
    uk: "🚚 Костюм за бронюванням <b>{number}</b> вже їде до вас Новою Поштою!\nТТН: <code>{ttn}</code>",
    ru: "🚚 Костюм по бронированию <b>{number}</b> уже едет к вам Новой Почтой!\nТТН: <code>{ttn}</code>",
  },
  "delivery.delivered": {
    uk: "📦 Посилку за бронюванням <b>{number}</b> доставлено. Гарного свята! 🎉",
    ru: "📦 Посылка по бронированию <b>{number}</b> доставлена. Отличного праздника! 🎉",
  },
  "return.reminder": {
    uk: "⏰ Нагадування: термін повернення костюма за бронюванням <b>{number}</b> — <b>{deadline}</b>.\n{returnHow}",
    ru: "⏰ Напоминание: срок возврата костюма по бронированию <b>{number}</b> — <b>{deadline}</b>.\n{returnHow}",
  },
  "return.expected": {
    uk: "📬 Чекаємо на повернення костюма за бронюванням <b>{number}</b> до {deadline}.\n{returnHow}",
    ru: "📬 Ждём возврат костюма по бронированию <b>{number}</b> до {deadline}.\n{returnHow}",
  },
  "return.received": {
    uk: "✅ Костюм за бронюванням <b>{number}</b> повернувся до нас. Дякуємо! Після перевірки повідомимо про заставу.",
    ru: "✅ Костюм по бронированию <b>{number}</b> вернулся к нам. Спасибо! После проверки сообщим о залоге.",
  },
  "deposit.refunded": {
    uk: "💸 Повернули заставу {amount} за бронюванням <b>{number}</b>. Чекаємо вас знову! 🎭",
    ru: "💸 Вернули залог {amount} по бронированию <b>{number}</b>. Ждём вас снова! 🎭",
  },
  "booking.overdue": {
    uk: "⚠️ Термін повернення за бронюванням <b>{number}</b> минув ({deadline}). Будь ласка, поверніть костюм якнайшвидше або напишіть нам тут.",
    ru: "⚠️ Срок возврата по бронированию <b>{number}</b> истёк ({deadline}). Пожалуйста, верните костюм как можно скорее или напишите нам здесь.",
  },
  "support.reply": {
    uk: "💬 Відповідь менеджера:\n\n{text}",
    ru: "💬 Ответ менеджера:\n\n{text}",
  },
  "pickup.details_changed": {
    uk: "📍 Оновлено адресу самовивозу для бронювання <b>{number}</b>:\n{address}",
    ru: "📍 Обновлён адрес самовывоза для бронирования <b>{number}</b>:\n{address}",
  },
} satisfies Record<string, Texts>;

export type ClientNotificationKey = keyof typeof NOTIFICATION_TEXTS;

export const BOT_TEXTS = {
  greeting: {
    uk: "Вітаємо! Це <b>{brand}</b> 🎭✨\n\nТут живуть костюми для свят, фотосесій і виступів:\n• оберіть образ у каталозі;\n• одразу побачите вільні дати;\n• бронюйте без очікування менеджера — підтвердження прийде сюди.\n\nЄ питання? Просто напишіть повідомлення в цей чат — ми передамо його менеджеру.",
    ru: "Здравствуйте! Это <b>{brand}</b> 🎭✨\n\nЗдесь живут костюмы для праздников, фотосессий и выступлений:\n• выберите образ в каталоге;\n• сразу увидите свободные даты;\n• бронируйте без ожидания менеджера — подтверждение придёт сюда.\n\nЕсть вопросы? Просто напишите сообщение в этот чат — мы передадим его менеджеру.",
  },
  catalogSoon: {
    uk: "Каталог відкриватиметься тут кнопкою — підключаємо найближчим часом.",
    ru: "Каталог будет открываться здесь кнопкой — подключаем в ближайшее время.",
  },
  btnCatalog: { uk: "🎭 Відкрити каталог", ru: "🎭 Открыть каталог" },
  btnRentals: { uk: "📋 Мої оренди", ru: "📋 Мои аренды" },
  btnSupport: { uk: "💬 Підтримка", ru: "💬 Поддержка" },
  btnTerms: { uk: "📄 Умови оренди", ru: "📄 Условия аренды" },
  btnDetails: { uk: "Деталі", ru: "Детали" },
  rentalsTitle: { uk: "📋 Ваші оренди:", ru: "📋 Ваши аренды:" },
  rentalsEmpty: {
    uk: "У вас ще немає оренд. Оберіть костюм у каталозі — бронювання підтвердиться одразу 🎭",
    ru: "У вас ещё нет аренд. Выберите костюм в каталоге — бронирование подтвердится сразу 🎭",
  },
  supportPrompt: {
    uk: "💬 Напишіть ваше питання одним повідомленням — ми передамо його менеджеру і відповімо тут.",
    ru: "💬 Напишите ваш вопрос одним сообщением — мы передадим его менеджеру и ответим здесь.",
  },
  supportReceived: {
    uk: "Дякуємо! Передали ваше повідомлення менеджеру — відповідь прийде в цей чат.",
    ru: "Спасибо! Передали ваше сообщение менеджеру — ответ придёт в этот чат.",
  },
  textOnly: {
    uk: "Поки що ми приймаємо лише текстові повідомлення. Опишіть, будь ласка, питання словами 🙏",
    ru: "Пока мы принимаем только текстовые сообщения. Опишите, пожалуйста, вопрос словами 🙏",
  },
  holdLine: { uk: "\n⏳ Оплатіть до {holdUntil}, інакше бронювання скасується автоматично.", ru: "\n⏳ Оплатите до {holdUntil}, иначе бронирование отменится автоматически." },
  returnPickup: { uk: "📍 Поверніть, будь ласка, за адресою: {address}", ru: "📍 Верните, пожалуйста, по адресу: {address}" },
  returnNovaPoshta: { uk: "🚚 Відправте посилку назад Новою Поштою не пізніше цього часу.", ru: "🚚 Отправьте посылку обратно Новой Почтой не позже этого времени." },
  methodPickup: { uk: "Самовивіз", ru: "Самовывоз" },
  methodNovaPoshta: { uk: "Нова Пошта", ru: "Новая Почта" },
  commandStart: { uk: "Головне меню", ru: "Главное меню" },
  commandRentals: { uk: "Мої оренди", ru: "Мои аренды" },
  commandHelp: { uk: "Написати менеджеру", ru: "Написать менеджеру" },
} satisfies Record<string, Texts>;

export type BotTextKey = keyof typeof BOT_TEXTS;

/** Replaces {placeholders}; values must already be HTML-escaped. Unknown placeholders → "". */
export function fill(template: string, vars: Record<string, string | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => vars[key] ?? "");
}
