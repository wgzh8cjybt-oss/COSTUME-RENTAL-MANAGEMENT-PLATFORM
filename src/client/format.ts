import type { Locale } from "@/i18n/dictionaries";

const money = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 0 });
const moneyWithKopecks = new Intl.NumberFormat("uk-UA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 160000 kopecks → "1 600 ₴"; 295050 → "2 950,50 ₴" (kopecks shown only when there are any). */
export function formatMoney(kopecks: number): string {
  return `${(kopecks % 100 === 0 ? money : moneyWithKopecks).format(kopecks / 100)} ₴`;
}

/** Ukrainian «доба» after a number: 1 доба, 2 доби, 5 діб; after «за» — «за 1 добу». */
export function dobyUk(n: number, afterZa = false): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return afterZa ? "добу" : "доба";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "доби";
  return "діб";
}

/** "2026-12-20" → "20.12.2026" */
export function formatDate(date: string): string {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}

/** ISO instant → "20.12.2026 10:00" in Kyiv */
export function formatDateTime(iso: string): string {
  const parts = new Intl.DateTimeFormat("uk-UA", {
    timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")}.${get("month")}.${get("year")} ${get("hour")}:${get("minute")}`;
}

/** Localized JSON field {"uk": "...", "ru": "..."} → string. */
export function pick(value: unknown, locale: Locale): string {
  if (!value || typeof value !== "object") return "";
  const v = value as Record<string, string | undefined>;
  return v[locale] ?? v.uk ?? "";
}

/** Today's date in Kyiv as YYYY-MM-DD. */
export function kyivToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" }).format(new Date());
}
