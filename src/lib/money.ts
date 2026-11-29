/** Money is stored and computed as integer kopecks (UAH × 100). Never use floats for totals. */
export type Kopecks = number;

export function assertKopecks(value: number, field = "amount"): Kopecks {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${field} must be an integer number of kopecks`);
  }
  return value;
}

/** Percentage of an amount, rounded half away from zero to whole kopecks. */
export function percentOf(amount: Kopecks, percent: number): Kopecks {
  const raw = (amount * percent) / 100;
  return Math.sign(raw) * Math.round(Math.abs(raw));
}

const uahFormatter = new Intl.NumberFormat("uk-UA", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

/** 160000 → "1 600 ₴" (uk-UA grouping). */
export function formatUAH(amount: Kopecks): string {
  return `${uahFormatter.format(amount / 100)} ₴`;
}
