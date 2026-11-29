import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { getPrisma } from "./client";

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Tx;

/** Extracts the PostgreSQL SQLSTATE from a Prisma / driver-adapter error, if any. */
export function pgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const e = error as {
    code?: unknown;
    meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown } } };
    cause?: { code?: unknown };
  };
  const candidates = [
    e.meta?.driverAdapterError?.cause?.originalCode,
    e.meta?.driverAdapterError?.cause?.code,
    e.meta?.code,
    e.cause?.code,
    e.code,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && /^[0-9A-Z]{5}$/.test(c)) return c;
  }
  return undefined;
}

export const PG = {
  UNIQUE_VIOLATION: "23505",
  EXCLUSION_VIOLATION: "23P01",
  SERIALIZATION_FAILURE: "40001",
  DEADLOCK: "40P01",
} as const;

/** Prisma unique-constraint error (P2002) or raw 23505. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002") ||
    pgErrorCode(error) === PG.UNIQUE_VIOLATION
  );
}

const RETRYABLE = new Set<string>([PG.SERIALIZATION_FAILURE, PG.DEADLOCK, PG.EXCLUSION_VIOLATION]);

/**
 * Runs `fn` in an interactive READ COMMITTED transaction and retries the whole
 * transaction on deadlock / serialization failure / exclusion conflict.
 */
export async function withTransaction<T>(
  fn: (tx: Tx) => Promise<T>,
  options: { retries?: number; db?: PrismaClient } = {},
): Promise<T> {
  const db = options.db ?? getPrisma();
  const retries = options.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
    } catch (error) {
      const code = pgErrorCode(error);
      if (attempt < retries && code !== undefined && RETRYABLE.has(code)) {
        await new Promise((r) => setTimeout(r, 20 * 2 ** attempt + Math.random() * 20));
        continue;
      }
      throw error;
    }
  }
}
