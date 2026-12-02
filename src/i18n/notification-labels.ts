import type { Locale } from "./dictionaries";

/** Human labels of customer notifications (history in «Мої замовлення» and in the panel). */
const LABELS: Record<string, { uk: string; ru: string }> = {
  "booking.confirmed": { uk: "Бронювання підтверджено", ru: "Бронирование подтверждено" },
  "booking.cancelled": { uk: "Бронювання скасовано", ru: "Бронирование отменено" },
  "booking.hold_expired": { uk: "Скасовано без оплати", ru: "Отменено без оплаты" },
  "booking.dates_changed": { uk: "Змінено дати", ru: "Изменены даты" },
  "booking.items_changed": { uk: "Змінено склад", ru: "Изменён состав" },
  "booking.prices_changed": { uk: "Змінено ціни", ru: "Изменены цены" },
  "payment.awaited": { uk: "Очікуємо оплату", ru: "Ожидаем оплату" },
  "payment.confirmed": { uk: "Оплату отримано", ru: "Оплата получена" },
  "deposit.received": { uk: "Завдаток отримано", ru: "Задаток получен" },
  "delivery.shipped": { uk: "Костюм відправлено", ru: "Костюм отправлен" },
  "delivery.delivered": { uk: "Посилку доставлено", ru: "Посылка доставлена" },
  "delivery.arrived": { uk: "Посилка у відділенні", ru: "Посылка в отделении" },
  "delivery.return_waybill": { uk: "ТТН для повернення", ru: "ТТН для возврата" },
  "return.reminder": { uk: "Нагадування про повернення", ru: "Напоминание о возврате" },
  "return.expected": { uk: "Очікуємо повернення", ru: "Ожидаем возврат" },
  "return.received": { uk: "Костюм повернено", ru: "Костюм возвращён" },
  "deposit.refunded": { uk: "Завдаток повернено", ru: "Задаток возвращён" },
  "deposit.withheld": { uk: "Завдаток утримано", ru: "Задаток удержан" },
  "booking.overdue": { uk: "Прострочення повернення", ru: "Просрочка возврата" },
  "pickup.details_changed": { uk: "Змінено адресу видачі", ru: "Изменён адрес выдачи" },
  "support.reply": { uk: "Відповідь менеджера", ru: "Ответ менеджера" },
  // Purchases (D-066).
  "sale.confirmed": { uk: "Замовлення на купівлю оформлено", ru: "Заказ на покупку оформлен" },
  "sale.completed": { uk: "Покупку отримано", ru: "Покупка получена" },
};

export function notificationLabel(key: string, locale: Locale): string {
  return LABELS[key]?.[locale] ?? key;
}

/** "24, 4 і 2 год" / "24, 4 и 2 ч" */
export function hoursList(hours: number[], locale: Locale): string {
  const unit = locale === "ru" ? "ч" : "год";
  const and = locale === "ru" ? "и" : "і";
  const parts = hours.map(String);
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} ${and} ${parts.at(-1)}` : (parts[0] ?? "");
  return `${text} ${unit}`;
}
