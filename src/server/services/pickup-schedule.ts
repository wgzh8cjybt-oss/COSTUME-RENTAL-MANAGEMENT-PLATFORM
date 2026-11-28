import { DateTime } from "luxon";
import { BUSINESS_TZ, isLocalDate, type LocalDate } from "@/lib/dates";
import type { BusinessSettings } from "./settings";

/** Pickup / return time slots from the owner's schedule (SPEC §9, D-038). Times are Kyiv local. */
type Pickup = BusinessSettings["pickup"];

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const fromMinutes = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function scheduleConfigured(p: Pickup): boolean {
  return p.enabled && p.weekdays.length > 0 && !!p.openTime && !!p.closeTime && !!p.slotMinutes;
}

/** Slot start times ("HH:mm") for a Kyiv date; past slots of today are dropped. */
export function pickupSlots(p: Pickup, date: LocalDate, now = new Date()): string[] {
  if (!scheduleConfigured(p) || !isLocalDate(date)) return [];
  const day = DateTime.fromISO(date, { zone: BUSINESS_TZ });
  if (!p.weekdays.includes(day.weekday)) return [];
  const open = toMinutes(p.openTime!);
  const close = toMinutes(p.closeTime!);
  const slots: string[] = [];
  for (let m = open; m < close; m += p.slotMinutes!) {
    const start = day.set({ hour: Math.floor(m / 60), minute: m % 60 });
    if (start.toJSDate() > now) slots.push(fromMinutes(m));
  }
  return slots;
}

/** True when `instant` is the start of a slot on an allowed weekday. */
export function isPickupSlot(p: Pickup, instant: Date): boolean {
  if (!scheduleConfigured(p)) return false;
  const k = DateTime.fromJSDate(instant).setZone(BUSINESS_TZ);
  if (!p.weekdays.includes(k.weekday) || k.second !== 0 || k.millisecond !== 0) return false;
  const m = k.hour * 60 + k.minute;
  const open = toMinutes(p.openTime!);
  return m >= open && m < toMinutes(p.closeTime!) && (m - open) % p.slotMinutes! === 0;
}
