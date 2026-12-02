import type { Db } from "@/server/db/tx";
import { computeBalances } from "./ledger";

/**
 * The deposit after the return check (owner 02.12.2026, D-096): «человек оплачивает залог и аренду сразу, а потом
 * ему возвращается залог после проверки костюма. Если с костюмом все хорошо, то мы возвращаем ему залог… если
 * повреждено, залог не возвращается». Money still moves by hand (CLAUDE.md): this only says what to do.
 */
export type DepositVerdict = {
  /** «Завдаток» still with us. */
  held: number;
  /** Damage, missing parts or a written-off piece found at the check. */
  damaged: boolean;
  /** What was found, piece by piece — the reason the customer reads if the deposit is kept. */
  reasons: string[];
};

export async function depositVerdict(db: Db, bookingId: string): Promise<DepositVerdict> {
  const [entries, inspections] = await Promise.all([
    db.ledgerEntry.findMany({ where: { bookingId }, select: { id: true, type: true, amount: true, reversesEntryId: true } }),
    db.returnInspection.findMany({
      where: { bookingId },
      orderBy: { inspectedAt: "asc" },
      include: { unit: { select: { inventoryNumber: true } }, damageReports: { select: { description: true } } },
    }),
  ]);
  const reasons: string[] = [];
  for (const i of inspections) {
    const n = i.unit.inventoryNumber;
    if (i.isDamaged || i.outcome === "DAMAGED") {
      reasons.push(`${n}: пошкодження — ${i.damageReports[0]?.description ?? i.notes ?? "див. огляд"}`);
    } else if (!i.completenessOk) {
      const missing = Array.isArray(i.missingItems) ? (i.missingItems as unknown[]).filter((x) => typeof x === "string").join(", ") : "";
      reasons.push(`${n}: неповна комплектація${missing ? ` — бракує: ${missing}` : ""}`);
    } else if (i.outcome === "RETIRED") {
      reasons.push(`${n}: списано після повернення${i.notes ? ` — ${i.notes}` : ""}`);
    }
  }
  return { held: computeBalances(entries).depositHeld, damaged: reasons.length > 0, reasons };
}
