import { DateTime } from "luxon";

/** Business time zone. All calendar dates shown to users are Europe/Kyiv dates. */
export const BUSINESS_TZ = "Europe/Kyiv";

/** Calendar date "YYYY-MM-DD" in the business time zone. */
export type LocalDate = string;

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

export function isLocalDate(value: string): value is LocalDate {
  return LOCAL_DATE_RE.test(value) && DateTime.fromISO(value, { zone: BUSINESS_TZ }).isValid;
}

export function isLocalDateTime(value: string): boolean {
  return LOCAL_DATETIME_RE.test(value) && DateTime.fromISO(value, { zone: BUSINESS_TZ }).isValid;
}

/** "2026-12-20T10:00" in Kyiv → UTC instant. */
export function kyivLocalToInstant(localDateTime: string): Date {
  const dt = DateTime.fromISO(localDateTime, { zone: BUSINESS_TZ });
  if (!dt.isValid) throw new RangeError(`Invalid local date-time: ${localDateTime}`);
  return dt.toJSDate();
}

/** Start of a Kyiv calendar day as a UTC instant. */
export function startOfKyivDay(date: LocalDate): Date {
  const dt = DateTime.fromISO(date, { zone: BUSINESS_TZ }).startOf("day");
  if (!dt.isValid) throw new RangeError(`Invalid date: ${date}`);
  return dt.toJSDate();
}

export function addDays(date: LocalDate, days: number): LocalDate {
  return DateTime.fromISO(date, { zone: "UTC" }).plus({ days }).toISODate()!;
}

/** Whole calendar days from `from` to `to` (to − from). */
export function diffDays(from: LocalDate, to: LocalDate): number {
  return Math.round(
    DateTime.fromISO(to, { zone: "UTC" }).diff(DateTime.fromISO(from, { zone: "UTC" }), "days").days,
  );
}

/** Kyiv calendar date of an instant. */
export function kyivDateOf(instant: Date): LocalDate {
  return DateTime.fromJSDate(instant).setZone(BUSINESS_TZ).toISODate()!;
}

export function kyivYearOf(instant: Date): number {
  return DateTime.fromJSDate(instant).setZone(BUSINESS_TZ).year;
}

/**
 * Minutes between two instants measured on the Kyiv wall clock, so that
 * "10:00 → 10:00 next day" is always 1440 minutes, also across DST changes.
 */
export function wallClockMinutes(from: Date, to: Date): number {
  const asNaive = (d: Date) => {
    const k = DateTime.fromJSDate(d).setZone(BUSINESS_TZ);
    return DateTime.fromObject(
      { year: k.year, month: k.month, day: k.day, hour: k.hour, minute: k.minute, second: k.second },
      { zone: "UTC" },
    );
  };
  return Math.round(asNaive(to).diff(asNaive(from), "minutes").minutes);
}

export function addHours(instant: Date, hours: number): Date {
  return new Date(instant.getTime() + hours * 3_600_000);
}

export function addMinutes(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * 60_000);
}

/** Prisma maps @db.Date to a JS Date at UTC midnight. */
export function localDateToDb(date: LocalDate): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function dbDateToLocal(value: Date): LocalDate {
  return value.toISOString().slice(0, 10);
}

/** DD.MM.YYYY */
export function formatDate(date: LocalDate): string {
  const [y, m, d] = date.split("-");
  return `${d}.${m}.${y}`;
}

/** DD.MM.YYYY HH:mm in Kyiv. */
export function formatDateTime(instant: Date): string {
  return DateTime.fromJSDate(instant).setZone(BUSINESS_TZ).toFormat("dd.LL.yyyy HH:mm");
}
