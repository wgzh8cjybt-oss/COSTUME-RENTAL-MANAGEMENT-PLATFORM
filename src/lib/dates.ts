// Business dates and times for Ukraine, without dependencies (Intl + the IANA time zone database).
//   LocalDate      "YYYY-MM-DD"        — calendar date in Kyiv (Nova Poshta periods, @db.Date columns)
//   LocalDateTime  "YYYY-MM-DDTHH:mm"  — wall-clock time in Kyiv (pickup and return times)
//   Date                               — an instant (stored as timestamptz)
// Durations that customers pay for are measured on the Kyiv wall clock, so DST changes do not add
// or remove an hour (SPEC §10).

export const BUSINESS_TZ = "Europe/Kyiv";

export type LocalDate = string;
export type LocalDateTime = string;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

const kyivFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: BUSINESS_TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function kyivParts(instant: Date): Parts {
  const parts = kyivFormat.formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

const pad = (n: number) => String(n).padStart(2, "0");

function isValidYmd(year: number, month: number, day: number): boolean {
  const t = new Date(Date.UTC(year, month - 1, day));
  return t.getUTCFullYear() === year && t.getUTCMonth() === month - 1 && t.getUTCDate() === day;
}

/** Kyiv wall-clock reading of an instant, as if it were UTC (milliseconds). */
function wallClockMs(instant: Date): number {
  const p = kyivParts(instant);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) + instant.getUTCMilliseconds();
}

function dateToUtcMs(date: LocalDate): number {
  const m = DATE_RE.exec(date);
  if (!m || !isLocalDate(date)) throw new RangeError(`Expected a date YYYY-MM-DD, got "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function isLocalDate(value: unknown): value is LocalDate {
  if (typeof value !== "string") return false;
  const m = DATE_RE.exec(value);
  return m !== null && isValidYmd(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function isLocalDateTime(value: unknown): value is LocalDateTime {
  if (typeof value !== "string") return false;
  const m = DATE_TIME_RE.exec(value);
  return m !== null && isValidYmd(Number(m[1]), Number(m[2]), Number(m[3])) && Number(m[4]) <= 23 && Number(m[5]) <= 59;
}

/** "2026-12-10T10:00" (Kyiv) → instant. A time inside the spring DST gap moves forward by an hour. */
export function kyivLocalToInstant(local: LocalDateTime): Date {
  const m = DATE_TIME_RE.exec(local);
  if (!m || !isLocalDateTime(local)) throw new RangeError(`Expected a date-time YYYY-MM-DDTHH:mm, got "${local}"`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // Guess with the offset at the wall-clock moment, then correct once with the offset at the guess.
  const guess = wall - (wallClockMs(new Date(wall)) - wall);
  return new Date(wall - (wallClockMs(new Date(guess)) - guess));
}

/** Calendar date in Kyiv of an instant. */
export function kyivDateOf(instant: Date): LocalDate {
  const p = kyivParts(instant);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function kyivYearOf(instant: Date): number {
  return kyivParts(instant).year;
}

/** Instant of 00:00 in Kyiv on that date. */
export function startOfKyivDay(date: LocalDate): Date {
  dateToUtcMs(date);
  return kyivLocalToInstant(`${date}T00:00`);
}

export function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(dateToUtcMs(date) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Calendar days from `from` to `to` (to − from): 20.12 → 22.12 = 2. */
export function diffDays(from: LocalDate, to: LocalDate): number {
  return Math.round((dateToUtcMs(to) - dateToUtcMs(from)) / MS_PER_DAY);
}

export function addHours(instant: Date, hours: number): Date {
  return new Date(instant.getTime() + hours * MS_PER_HOUR);
}

export function addMinutes(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MS_PER_MINUTE);
}

/** Minutes between two instants on the Kyiv wall clock (a 25-hour DST day still counts as 1440). */
export function wallClockMinutes(from: Date, to: Date): number {
  return Math.round((wallClockMs(to) - wallClockMs(from)) / MS_PER_MINUTE);
}

/** LocalDate → Date for a PostgreSQL `date` column (UTC midnight, as Prisma expects). */
export function localDateToDb(date: LocalDate): Date {
  return new Date(dateToUtcMs(date));
}

/** Date from a PostgreSQL `date` column → LocalDate. */
export function dbDateToLocal(value: Date): LocalDate {
  return value.toISOString().slice(0, 10);
}

/** "2026-12-20" → "20.12.2026" */
export function formatDate(date: LocalDate): string {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}

/** Instant → "20.12.2026 10:00" in Kyiv. */
export function formatDateTime(instant: Date): string {
  const p = kyivParts(instant);
  return `${pad(p.day)}.${pad(p.month)}.${p.year} ${pad(p.hour)}:${pad(p.minute)}`;
}
