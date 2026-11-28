import { withTransaction, type Tx } from "@/server/db/tx";

/**
 * Exactly-once processing of inbound webhooks / external events (SPEC §20, test 16).
 * The dedupe row and the handler's effects commit together: a duplicate delivery is a no-op,
 * a failed handler leaves no row so the sender's retry is processed.
 */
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
