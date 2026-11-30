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

const uahWhole = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 0 });
const uahWithKopecks = new Intl.NumberFormat("uk-UA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 160000 → "1 600 ₴"; 295050 → "2 950,50 ₴" (uk-UA grouping; kopecks shown only when there are any). */
export function formatUAH(amount: Kopecks): string {
  return `${(amount % 100 === 0 ? uahWhole : uahWithKopecks).format(amount / 100)} ₴`;
}
