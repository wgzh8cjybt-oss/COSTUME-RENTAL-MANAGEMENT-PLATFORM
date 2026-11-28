const NBSP = " ";

/** Telegram HTML parse mode only needs these three escaped. */
export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 160000 -> "1 600 ₴", 160050 -> "1 600,50 ₴": space-grouped thousands, decimal comma, kopiykas only when present. */
export function formatUah(minor: number): string {
  const whole = Math.trunc(minor / 100);
  const kopiykas = Math.abs(minor % 100);
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return `${grouped}${kopiykas ? `,${String(kopiykas).padStart(2, "0")}` : ""}${NBSP}₴`;
}

/** "2026-12-20" -> "20.12.2026". Anything else is returned unchanged. */
export function formatDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : iso;
}
