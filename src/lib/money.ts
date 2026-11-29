// Money is stored as integer kopecks (UAH minor units); never floats.

export type Kopecks = number;

const whole = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 0 });
const withKopecks = new Intl.NumberFormat("uk-UA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 360000 → "3 600 ₴", 160050 → "1 600,50 ₴" (uk-UA grouping). */
export function formatUAH(amount: Kopecks): string {
  return `${(amount % 100 === 0 ? whole : withKopecks).format(amount / 100)} ₴`;
}

/** `percent`% of an amount in kopecks, rounded half up: 10% of 333 → 33, of 335 → 34. */
export function percentOf(amount: Kopecks, percent: number): Kopecks {
  return Math.round((amount * percent) / 100);
}
