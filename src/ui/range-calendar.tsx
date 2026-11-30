"use client";

import { useEffect, useMemo, useState } from "react";
import { useApp } from "@/client/app-context";
import { cx } from "./kit";
import { IconChevronLeft, IconChevronRight } from "./icons";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const parse = (s: string) => new Date(`${s}T00:00:00Z`);
const addDays = (s: string, n: number) => iso(new Date(parse(s).getTime() + n * 86_400_000));

function monthDays(year: number, month: number) {
  const first = new Date(Date.UTC(year, month, 1));
  const lead = (first.getUTCDay() + 6) % 7; // Monday-first
  const count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: Array<string | null> = Array.from({ length: lead }, () => null);
  for (let d = 1; d <= count; d++) cells.push(iso(new Date(Date.UTC(year, month, d))));
  return cells;
}

export type RangeCalendarProps = {
  start: string | null;
  end: string | null;
  minDate: string;
  /** date → free; undefined while loading. */
  availability: Record<string, boolean> | undefined;
  onChange(start: string | null, end: string | null): void;
  onMonthChange(from: string, to: string): void;
  readOnly?: boolean;
  /** Extra rule, e.g. pickup only on working weekdays. */
  isDayAllowed?: (day: string) => boolean;
  /** One day instead of a range (e.g. when a purchase is picked up, D-066): start = end. */
  single?: boolean;
};

/** Month calendar with free/busy days and two-tap range selection (start → end). */
export function RangeCalendar({ start, end, minDate, availability, onChange, onMonthChange, readOnly, isDayAllowed, single }: RangeCalendarProps) {
  const { locale, t } = useApp();
  const initial = parse(start ?? minDate);
  const [cursor, setCursor] = useState({ y: initial.getUTCFullYear(), m: initial.getUTCMonth() });
  const cells = useMemo(() => monthDays(cursor.y, cursor.m), [cursor]);
  const title = new Intl.DateTimeFormat(locale === "ru" ? "ru-RU" : "uk-UA", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(Date.UTC(cursor.y, cursor.m, 1)),
  );

  useEffect(() => {
    const from = iso(new Date(Date.UTC(cursor.y, cursor.m, 1)));
    const to = iso(new Date(Date.UTC(cursor.y, cursor.m + 1, 0)));
    onMonthChange(from < minDate ? minDate : from, to < minDate ? minDate : to);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the visible month changes
  }, [cursor.y, cursor.m]);

  const canPrev = iso(new Date(Date.UTC(cursor.y, cursor.m, 0))) >= minDate;
  const shift = (delta: number) =>
    setCursor((c) => {
      const d = new Date(Date.UTC(c.y, c.m + delta, 1));
      return { y: d.getUTCFullYear(), m: d.getUTCMonth() };
    });

  const select = (day: string) => {
    if (readOnly) return;
    if (single) return onChange(day, day);
    if (!start || end || day < start) return onChange(day, null);
    // The range must not cross a busy day.
    for (let d = start; d <= day; d = addDays(d, 1)) {
      if (availability && availability[d] === false) return onChange(day, null);
    }
    onChange(start, day);
  };

  return (
    <div className="rounded-3xl bg-section p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <button type="button" className="rounded-full p-2 text-accent disabled:opacity-30" disabled={!canPrev} onClick={() => shift(-1)} aria-label="prev">
          <IconChevronLeft />
        </button>
        <span className="font-semibold capitalize">{title}</span>
        <button type="button" className="rounded-full p-2 text-accent" onClick={() => shift(1)} aria-label="next">
          <IconChevronRight />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-y-1 text-center text-[11px] font-medium text-hint">
        {[1, 2, 3, 4, 5, 6, 7].map((d) => (
          <span key={d}>{t(`weekday.${d}` as "weekday.1")}</span>
        ))}
      </div>
      <div className="mt-1 grid grid-cols-7 gap-y-1">
        {cells.map((day, i) => {
          if (!day) return <span key={`e${i}`} />;
          const past = day < minDate || (isDayAllowed ? !isDayAllowed(day) : false);
          const free = availability?.[day];
          const busy = free === false;
          const inRange = start && end && day > start && day < end;
          const edge = day === start || day === end;
          return (
            <button
              key={day}
              type="button"
              disabled={past || busy || readOnly || availability === undefined}
              onClick={() => select(day)}
              className={cx(
                "mx-auto grid h-10 w-full place-items-center text-sm tabular-nums transition",
                edge && "rounded-xl bg-accent font-bold text-white",
                inRange && "bg-accent-soft text-accent",
                !edge && !inRange && !past && !busy && "rounded-xl text-fg",
                past && "text-hint/40",
                busy && !past && "text-hint/50 line-through",
              )}
            >
              {Number(day.slice(8))}
            </button>
          );
        })}
      </div>
      {availability === undefined && <div className="mt-2 h-1 animate-pulse rounded bg-accent-soft" />}
    </div>
  );
}
