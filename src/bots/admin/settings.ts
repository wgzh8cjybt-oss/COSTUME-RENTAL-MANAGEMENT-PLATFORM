import { formatUAH } from "@/lib/money";
import type { Actor } from "@/server/auth/actor";
import { DomainError } from "@/server/errors";
import { escapeHtml, type InlineButton, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import { getSettings, updateSettings, type BusinessSettings, type SettingsPatch } from "@/server/services/settings";

/** Owner's settings screen in the admin bot (stage 5: "simple settings"). Values are validated by the settings service. */
type UiLike = { send(text: string, markup?: ReplyMarkup): Promise<void>; show(text: string, markup?: ReplyMarkup): Promise<void> };

type Field = {
  label: string;
  kind: "enum" | "int" | "text" | "toggle" | "multi" | "time" | "penalty";
  options?: Array<[string, string]>;
  hint?: string;
  show(s: BusinessSettings): string;
  /** Builds the patch from a typed/clicked value. */
  patch(value: string, s: BusinessSettings): SettingsPatch;
};

const WEEKDAYS: Array<[string, string]> = [["1", "Пн"], ["2", "Вт"], ["3", "Ср"], ["4", "Чт"], ["5", "Пт"], ["6", "Сб"], ["7", "Нд"]];
const onOff = (v: boolean) => (v ? "увімкнено" : "вимкнено");
const none = (v: unknown) => (v === null || v === undefined || v === "" ? "— не задано" : String(v));

function int(value: string, min: number, max: number): number {
  const n = Number(value.trim());
  if (!Number.isInteger(n) || n < min || n > max) throw new DomainError("VALIDATION", `Ціле число від ${min} до ${max}`);
  return n;
}

function toggleIn<T>(list: T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

export const SETTINGS_FIELDS: Record<string, Field> = {
  dm: {
    label: "Як рахуються доби", kind: "enum",
    options: [["HOURS_24", "кожні 24 години"], ["NIGHTS", "за ночами"], ["CALENDAR_DAYS", "календарні дні"]],
    show: (s) => (s.rental.dayMode ? { HOURS_24: "кожні 24 години", NIGHTS: "за ночами", CALENDAR_DAYS: "календарні дні" }[s.rental.dayMode] : "— не задано"),
    patch: (v) => ({ rental: { dayMode: v as BusinessSettings["rental"]["dayMode"] } }),
  },
  mh: { label: "Мінімальна оренда, год", kind: "int", hint: "наприклад 24", show: (s) => none(s.rental.minRentalHours), patch: (v) => ({ rental: { minRentalHours: int(v, 1, 1440) } }) },
  bb: { label: "Підготовка перед видачею, год", kind: "int", hint: "наприклад 12", show: (s) => none(s.buffers.beforeHours), patch: (v) => ({ buffers: { beforeHours: int(v, 0, 1440) } }) },
  ba: { label: "Огляд/чистка після повернення, год", kind: "int", hint: "наприклад 24", show: (s) => none(s.buffers.afterHours), patch: (v) => ({ buffers: { afterHours: int(v, 0, 1440) } }) },
  ne: { label: "Нова Пошта", kind: "toggle", show: (s) => onOff(s.novaPoshta.enabled), patch: (v) => ({ novaPoshta: { enabled: v === "1" } }) },
  no: { label: "НП: днів доставки до клієнта", kind: "int", hint: "наприклад 1", show: (s) => none(s.novaPoshta.outboundTransitDays), patch: (v) => ({ novaPoshta: { outboundTransitDays: int(v, 0, 30) } }) },
  nb: { label: "НП: днів доставки назад", kind: "int", hint: "наприклад 1", show: (s) => none(s.novaPoshta.returnTransitDays), patch: (v) => ({ novaPoshta: { returnTransitDays: int(v, 0, 30) } }) },
  pe: { label: "Самовивіз", kind: "toggle", show: (s) => onOff(s.pickup.enabled), patch: (v) => ({ pickup: { enabled: v === "1" } }) },
  pa: { label: "Адреса самовивозу", kind: "text", hint: "вулиця, будинок, орієнтир", show: (s) => none(s.pickup.address), patch: (v) => ({ pickup: { address: v.trim() } }) },
  pi: { label: "Як нас знайти", kind: "text", hint: "вхід, поверх, телефон", show: (s) => none(s.pickup.instructions), patch: (v) => ({ pickup: { instructions: v.trim() } }) },
  pd: {
    label: "Дні видачі", kind: "multi", options: WEEKDAYS,
    show: (s) => s.pickup.weekdays.map((d) => WEEKDAYS[d - 1]?.[1]).join(", ") || "— не задано",
    patch: (v, s) => ({ pickup: { weekdays: toggleIn(s.pickup.weekdays, Number(v)).sort() } }),
  },
  po: { label: "Початок видачі", kind: "time", hint: "наприклад 10:00", show: (s) => none(s.pickup.openTime), patch: (v) => ({ pickup: { openTime: v.trim() } }) },
  pc: { label: "Кінець видачі", kind: "time", hint: "наприклад 19:00", show: (s) => none(s.pickup.closeTime), patch: (v) => ({ pickup: { closeTime: v.trim() } }) },
  ps: {
    label: "Крок запису, хв", kind: "enum", options: [["15", "15 хв"], ["30", "30 хв"], ["60", "60 хв"]],
    show: (s) => none(s.pickup.slotMinutes), patch: (v) => ({ pickup: { slotMinutes: Number(v) } }),
  },
  ye: { label: "Скасування без оплати", kind: "toggle", show: (s) => onOff(s.prepayment.enabled), patch: (v) => ({ prepayment: { enabled: v === "1" } }) },
  ym: { label: "Час на оплату, хв", kind: "int", hint: "наприклад 120", show: (s) => none(s.prepayment.holdMinutes), patch: (v) => ({ prepayment: { holdMinutes: int(v, 5, 60 * 24 * 14) } }) },
  rr: {
    label: "Нагадування про повернення", kind: "multi", options: [["24", "24 год"], ["12", "12 год"], ["8", "8 год"], ["4", "4 год"], ["2", "2 год"]],
    show: (s) => s.notifications.returnReminderHours.map((h) => `${h} год`).join(", ") || "вимкнено",
    patch: (v, s) => ({ notifications: { returnReminderHours: toggleIn<number>(s.notifications.returnReminderHours, Number(v)) as Array<24 | 12 | 8 | 4 | 2> } }),
  },
  op: {
    label: "Штраф за прострочення", kind: "penalty",
    hint: "«немає», «фікс 100» (грн за добу за екземпляр) або «% 50» (% добової ціни)",
    show: (s) => {
      const p = s.rental.overduePenalty;
      if (!p) return "немає";
      return p.mode === "FIXED_PER_DAY" ? `${formatUAH(p.amountPerDay)} за добу` : `${p.percent}% добової ціни`;
    },
    patch: (v) => {
      const t = v.trim().toLowerCase();
      if (/^(немає|нет|0|-)$/.test(t)) return { rental: { overduePenalty: null } };
      const fixed = t.match(/^фікс\s+(\d+(?:[.,]\d{1,2})?)$/);
      if (fixed) return { rental: { overduePenalty: { mode: "FIXED_PER_DAY", amountPerDay: Math.round(Number(fixed[1]!.replace(",", ".")) * 100) } } };
      const pct = t.match(/^%\s*(\d+(?:[.,]\d+)?)$/);
      if (pct) return { rental: { overduePenalty: { mode: "DAY_PRICE_PERCENT", percent: Number(pct[1]!.replace(",", ".")) } } };
      throw new DomainError("VALIDATION", "penalty format");
    },
  },
  br: { label: "Назва", kind: "text", hint: "наприклад Агентство «Святкове сяйво»", show: (s) => s.brand.name, patch: (v) => ({ brand: { name: v.trim() } }) },
};

export async function applySetting(actor: Actor, key: string, value: string): Promise<void> {
  const field = SETTINGS_FIELDS[key];
  if (!field) throw new DomainError("VALIDATION", "unknown setting");
  if (field.kind === "time" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) throw new DomainError("VALIDATION", "HH:mm");
  const current = await getSettings();
  await updateSettings(actor, field.patch(value, current));
}

export async function settingsMenu(ui: UiLike, replace = false): Promise<void> {
  const s = await getSettings();
  const lines = Object.values(SETTINGS_FIELDS).map((f) => `• ${f.label}: <b>${escapeHtml(f.show(s))}</b>`);
  const keys = Object.keys(SETTINGS_FIELDS);
  const rows: InlineButton[][] = [];
  for (let i = 0; i < keys.length; i += 2) {
    rows.push(keys.slice(i, i + 2).map((k) => ({ text: SETTINGS_FIELDS[k]!.label.slice(0, 30), callback_data: `sf:${k}` })));
  }
  const text = `<b>⚙️ Налаштування</b>\n\n${lines.join("\n")}\n\nОберіть, що змінити:`;
  return replace ? ui.show(text, { inline_keyboard: rows }) : ui.send(text, { inline_keyboard: rows });
}

export async function settingButtons(key: string, ui: UiLike, askText: () => Promise<unknown>): Promise<void> {
  const field = SETTINGS_FIELDS[key];
  if (!field) return;
  const s = await getSettings();
  const back: InlineButton[] = [{ text: "⬅️ До налаштувань", callback_data: "ss" }];
  if (field.kind === "enum") {
    return ui.show(`${field.label}: зараз <b>${escapeHtml(field.show(s))}</b>`, {
      inline_keyboard: [...field.options!.map(([v, label]) => [{ text: label, callback_data: `sv:${key}:${v}` }]), back],
    });
  }
  if (field.kind === "toggle") {
    return ui.show(`${field.label}: зараз <b>${escapeHtml(field.show(s))}</b>`, {
      inline_keyboard: [[{ text: "Увімкнути", callback_data: `sv:${key}:1` }, { text: "Вимкнути", callback_data: `sv:${key}:0` }], back],
    });
  }
  if (field.kind === "multi") {
    const selected = key === "pd" ? s.pickup.weekdays.map(String) : s.notifications.returnReminderHours.map(String);
    return ui.show(`${field.label}: <b>${escapeHtml(field.show(s))}</b>\nНатискайте, щоб увімкнути або вимкнути:`, {
      inline_keyboard: [
        field.options!.map(([v, label]) => ({ text: `${selected.includes(v) ? "✅" : "▫️"} ${label}`, callback_data: `sv:${key}:${v}` })),
        back,
      ],
    });
  }
  await askText();
  return ui.show(`${field.label}: зараз <b>${escapeHtml(field.show(s))}</b>\nНадішліть нове значення${field.hint ? ` (${escapeHtml(field.hint)})` : ""}:`, {
    inline_keyboard: [back],
  });
}
