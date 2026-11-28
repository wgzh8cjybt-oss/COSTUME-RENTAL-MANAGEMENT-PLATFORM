import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/server/db/client";
import type { Tx } from "@/server/db/tx";

/** Generic PostgreSQL job queue (no Redis): enqueue inside business transactions (outbox). */
export async function enqueueJob(
  tx: Tx,
  input: { type: string; payload: Prisma.InputJsonValue; runAt?: Date; dedupeKey?: string; maxAttempts?: number },
) {
  await tx.job.createMany({
    data: [{ type: input.type, payload: input.payload, runAt: input.runAt, dedupeKey: input.dedupeKey, maxAttempts: input.maxAttempts }],
    skipDuplicates: true,
  });
}

export type ClaimedJob = { id: string; type: string; payload: unknown; attempts: number; maxAttempts: number };

export async function claimJobs(workerId: string, limit: number, now = new Date()): Promise<ClaimedJob[]> {
  return getPrisma().$queryRaw<ClaimedJob[]>`
    UPDATE "Job" j SET status = 'RUNNING', "lockedAt" = ${now}, "lockedBy" = ${workerId}, attempts = j.attempts + 1
    WHERE j.id IN (
      SELECT id FROM "Job" WHERE status = 'PENDING' AND "runAt" <= ${now}
      ORDER BY "runAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING j.id::text AS id, j.type, j.payload, j.attempts, j."maxAttempts"`;
}

export async function completeJob(id: string) {
  await getPrisma().job.update({ where: { id }, data: { status: "DONE", finishedAt: new Date(), lockedAt: null } });
}

export async function failJob(job: ClaimedJob, error: string, now = new Date()) {
  const retry = job.attempts < job.maxAttempts;
  await getPrisma().job.update({
    where: { id: job.id },
    data: {
      status: retry ? "PENDING" : "FAILED",
      lastError: error.slice(0, 2000),
      lockedAt: null,
      runAt: retry ? new Date(now.getTime() + Math.min(60, 2 ** job.attempts) * 60_000) : undefined,
      finishedAt: retry ? null : now,
    },
  });
}

/** Handlers are registered by later stages (notifications sender, NP tracking, AI photos). */
export type JobHandler = (payload: unknown) => Promise<void>;
export const jobHandlers = new Map<string, JobHandler>();
