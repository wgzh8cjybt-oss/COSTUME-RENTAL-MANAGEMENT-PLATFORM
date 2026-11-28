import { getPrisma } from "@/server/db/client";
import { withTransaction, type Tx } from "@/server/db/tx";

/**
 * Exactly-once processing of inbound webhooks / external events (SPEC §20, test 16).
 * The dedupe row and the handler's effects commit together: a duplicate delivery is a no-op,
 * a failed handler leaves no row so the sender's retry is processed.
 */
/**
 * Marks an event as received; false when it was already seen. Used where the handler runs its
 * own transactions (admin bot): a duplicate delivery never repeats an operation; a failed one
 * is not retried automatically (staff can press the button again; money ops are idempotent).
 */
export async function claimInboundEvent(source: string, externalId: string): Promise<boolean> {
  const db = getPrisma();
  const inserted = await db.inboundEvent.createMany({ data: [{ source, externalId, processedAt: new Date() }], skipDuplicates: true });
  return inserted.count === 1;
}

export async function processInboundOnce<T>(
  source: string,
  externalId: string,
  handler: (tx: Tx) => Promise<T>,
): Promise<{ duplicate: true } | { duplicate: false; result: T }> {
  return withTransaction(async (tx) => {
    const inserted = await tx.inboundEvent.createMany({ data: [{ source, externalId }], skipDuplicates: true });
    if (inserted.count === 0) return { duplicate: true } as const;
    const result = await handler(tx);
    await tx.inboundEvent.update({
      where: { source_externalId: { source, externalId } },
      data: { processedAt: new Date() },
    });
    return { duplicate: false, result } as const;
  });
}
